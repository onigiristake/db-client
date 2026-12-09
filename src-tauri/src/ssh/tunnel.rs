use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{HashAlg, PublicKeyOrCertificate};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use super::auth::{AuthEnv, authenticate};
use super::known_hosts::{HostKeyStatus, KnownHostsVerifier};
use super::route::RouteHop;
use crate::error::{AppError, AppResult};
use crate::prompt::{PROMPT_TIMEOUT, PromptHub, PromptRequest, PromptResponse};

const KEEPALIVE_MAX: usize = 3;
const HANDSHAKE_GRACE: Duration = Duration::from_secs(15);

pub struct ClientHandler {
    host: String,
    port: u16,
    verifier: Arc<KnownHostsVerifier>,
    prompts: Arc<PromptHub>,
    context: String,
    verdict: Arc<Mutex<Option<AppError>>>,
}

impl ClientHandler {
    /// 接続を止めた理由を記録する。russh には真偽値しか返せないため、理由は別に保持する。
    ///
    /// 引数: `error` は利用者に見せるエラー。
    fn reject(&self, error: AppError) {
        *self.verdict.lock().unwrap_or_else(|p| p.into_inner()) = Some(error);
    }
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    /// サーバのホスト鍵を known_hosts と照合し、未登録なら利用者に確認する。
    ///
    /// 引数: `server_public_key` はサーバが示した鍵。
    /// 戻り値: 接続を続けてよければ `true`。
    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(_) => {
                self.reject(AppError::host_key(
                    "証明書によるホスト認証には対応していません",
                ));
                return Ok(false);
            }
        };
        match self.verifier.check(&self.host, self.port, &key) {
            HostKeyStatus::Trusted => Ok(true),
            HostKeyStatus::Revoked => {
                self.reject(AppError::host_key(format!(
                    "{}:{} のホスト鍵は失効（@revoked）として登録されているため接続を中止しました",
                    self.host, self.port
                )));
                Ok(false)
            }
            HostKeyStatus::Changed { file, line } => {
                self.reject(AppError::host_key(format!(
                    "{}:{} のホスト鍵が登録済みの鍵（{}:{}）と一致しません。中間者攻撃の可能性があるため接続を中止しました",
                    self.host,
                    self.port,
                    file.display(),
                    line
                )));
                Ok(false)
            }
            HostKeyStatus::Unreadable { file, reason } => {
                self.reject(AppError::host_key(format!(
                    "known_hosts（{}）を読めないため、{}:{} のホスト鍵を確かめられません: {reason}",
                    file.display(),
                    self.host,
                    self.port
                )));
                Ok(false)
            }
            HostKeyStatus::Unknown { other_types_known } => {
                let request = PromptRequest::HostKey {
                    host: self.host.clone(),
                    port: self.port,
                    algorithm: key.algorithm().to_string(),
                    fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
                    other_types_known,
                };
                match self.prompts.ask(&self.context, request).await {
                    Ok(PromptResponse::HostKey { accept: true }) => {
                        if let Err(err) = self.verifier.learn(&self.host, self.port, &key) {
                            tracing::warn!("ホスト鍵を保存できません: {err}");
                        }
                        Ok(true)
                    }
                    Ok(_) => {
                        self.reject(AppError::cancelled());
                        Ok(false)
                    }
                    Err(err) => {
                        self.reject(err);
                        Ok(false)
                    }
                }
            }
        }
    }
}

pub struct TunnelDeps {
    pub prompts: Arc<PromptHub>,
    pub context: String,
    pub home: PathBuf,
    pub app_known_hosts: PathBuf,
}

pub struct SshTunnel {
    handles: Vec<Arc<Handle<ClientHandler>>>,
    local_port: u16,
    accept_task: JoinHandle<()>,
}

impl SshTunnel {
    /// 経路に沿って SSH を順に張り、最後の段から DB への転送をローカルポートで待ち受ける。
    ///
    /// 引数: `route` は接続順のホップ、`target_host`・`target_port` は最後の段から見た DB の宛先、`deps` は確認ダイアログなど。
    /// 戻り値: 開いたトンネル。
    pub async fn open(
        route: &[RouteHop],
        target_host: &str,
        target_port: u16,
        deps: &TunnelDeps,
    ) -> AppResult<Self> {
        if route.is_empty() {
            return Err(AppError::invalid("SSH の経路が空です"));
        }
        let mut handles: Vec<Arc<Handle<ClientHandler>>> = Vec::new();
        for hop in route {
            match connect_hop(hop, handles.last(), deps).await {
                Ok(handle) => handles.push(Arc::new(handle)),
                Err(err) => {
                    disconnect_all(&handles).await;
                    return Err(err);
                }
            }
        }
        let listener = match TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await {
            Ok(listener) => listener,
            Err(err) => {
                disconnect_all(&handles).await;
                return Err(AppError::ssh(format!(
                    "ローカルの転送ポートを開けません: {err}"
                )));
            }
        };
        let local_port = listener.local_addr()?.port();
        let last = handles
            .last()
            .cloned()
            .ok_or_else(|| AppError::internal("SSH の経路が空です"))?;
        let accept_task = tokio::spawn(forward_loop(
            listener,
            last,
            target_host.to_owned(),
            target_port,
        ));
        Ok(Self {
            handles,
            local_port,
            accept_task,
        })
    }

    /// 転送用に待ち受けているローカルポートを返す。
    ///
    /// 戻り値: 127.0.0.1 上のポート番号。
    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    /// すべての段の SSH 接続が生きているかを返す。
    ///
    /// 戻り値: どれも切れていなければ `true`。
    pub fn is_alive(&self) -> bool {
        !self.accept_task.is_finished() && self.handles.iter().all(|handle| !handle.is_closed())
    }

    /// 転送をやめ、内側の段から順に切断する。
    pub async fn close(self) {
        self.accept_task.abort();
        disconnect_all(&self.handles).await;
    }
}

impl Drop for SshTunnel {
    /// 破棄時に待ち受けを止める。
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

/// 1 段分の SSH 接続を張り、認証まで行う。2 段目以降は前の段の `direct-tcpip` チャネルを通す。
///
/// 引数: `hop` は経路の 1 段、`previous` は前の段のセッション、`deps` は確認ダイアログなど。
/// 戻り値: 認証済みのセッション。
async fn connect_hop(
    hop: &RouteHop,
    previous: Option<&Arc<Handle<ClientHandler>>>,
    deps: &TunnelDeps,
) -> AppResult<Handle<ClientHandler>> {
    let verdict = Arc::new(Mutex::new(None));
    let handler = ClientHandler {
        host: hop.host.clone(),
        port: hop.port,
        verifier: Arc::new(KnownHostsVerifier::new(
            hop.known_hosts_files.clone(),
            deps.app_known_hosts.clone(),
        )),
        prompts: deps.prompts.clone(),
        context: deps.context.clone(),
        verdict: verdict.clone(),
    };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(hop.keepalive_secs)),
        keepalive_max: KEEPALIVE_MAX,
        nodelay: true,
        ..Default::default()
    });
    let connect_timeout = Duration::from_secs(hop.connect_timeout_secs);
    let handshake_timeout = connect_timeout + PROMPT_TIMEOUT + HANDSHAKE_GRACE;
    let timeout_error = || {
        AppError::timeout(format!(
            "{}（{}:{}）への接続が {} 秒以内に応答しませんでした",
            hop.label, hop.host, hop.port, hop.connect_timeout_secs
        ))
    };
    let handshake_timeout_error = || {
        AppError::timeout(format!(
            "{}（{}:{}）との SSH の開始（鍵交換・ホスト鍵の確認）が {} 秒以内に終わりませんでした",
            hop.label,
            hop.host,
            hop.port,
            handshake_timeout.as_secs()
        ))
    };
    let connect_error = |err: russh::Error| {
        take_verdict(&verdict).unwrap_or_else(|| {
            AppError::ssh(format!(
                "{}（{}:{}）への SSH 接続に失敗しました: {err}",
                hop.label, hop.host, hop.port
            ))
        })
    };

    let mut handle = match previous {
        None => {
            let stream = tokio::time::timeout(
                connect_timeout,
                TcpStream::connect((hop.host.as_str(), hop.port)),
            )
            .await
            .map_err(|_| timeout_error())?
            .map_err(|err| {
                AppError::ssh(format!(
                    "{}（{}:{}）に接続できません: {err}",
                    hop.label, hop.host, hop.port
                ))
            })?;
            stream.set_nodelay(true)?;
            tokio::time::timeout(
                handshake_timeout,
                client::connect_stream(config, stream, handler),
            )
            .await
            .map_err(|_| handshake_timeout_error())?
            .map_err(connect_error)?
        }
        Some(previous) => {
            let channel = tokio::time::timeout(
                connect_timeout,
                previous.channel_open_direct_tcpip(
                    hop.host.clone(),
                    u32::from(hop.port),
                    "127.0.0.1",
                    0,
                ),
            )
            .await
            .map_err(|_| timeout_error())?
            .map_err(|err| {
                AppError::ssh(format!(
                    "前の段から {}（{}:{}）へ転送できません: {err}",
                    hop.label, hop.host, hop.port
                ))
            })?;
            tokio::time::timeout(
                handshake_timeout,
                client::connect_stream(config, channel.into_stream(), handler),
            )
            .await
            .map_err(|_| handshake_timeout_error())?
            .map_err(connect_error)?
        }
    };

    let env = AuthEnv {
        prompts: &deps.prompts,
        context: &deps.context,
        home: &deps.home,
    };
    if let Err(err) = authenticate(&mut handle, hop, &env).await {
        disconnect(&handle).await;
        return Err(err);
    }
    Ok(handle)
}

/// 記録された接続中止の理由を取り出す。
///
/// 引数: `verdict` は理由の保管場所。
/// 戻り値: 記録されていれば理由。
fn take_verdict(verdict: &Mutex<Option<AppError>>) -> Option<AppError> {
    verdict.lock().unwrap_or_else(|p| p.into_inner()).take()
}

/// ローカルポートへの接続を受け付け、そのたびに最後の段から DB への `direct-tcpip` チャネルを開いて中継する。
///
/// 引数: `listener` は待ち受け、`last` は最後の段のセッション、`host`・`port` は DB の宛先。
async fn forward_loop(
    listener: TcpListener,
    last: Arc<Handle<ClientHandler>>,
    host: String,
    port: u16,
) {
    loop {
        let (mut socket, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(err) => {
                tracing::warn!("ローカル転送の待ち受けを終了します: {err}");
                return;
            }
        };
        let last = last.clone();
        let host = host.clone();
        tokio::spawn(async move {
            if let Err(err) = socket.set_nodelay(true) {
                tracing::debug!("TCP_NODELAY を設定できません: {err}");
            }
            match last
                .channel_open_direct_tcpip(
                    host,
                    u32::from(port),
                    peer.ip().to_string(),
                    u32::from(peer.port()),
                )
                .await
            {
                Ok(channel) => {
                    let mut stream = channel.into_stream();
                    if let Err(err) = tokio::io::copy_bidirectional(&mut socket, &mut stream).await
                    {
                        tracing::debug!("転送を終了しました: {err}");
                    }
                }
                Err(err) => tracing::warn!("SSH 経由で DB に接続できません: {err}"),
            }
        });
    }
}

/// セッションを切断する。失敗しても後片付けなのでログに残すだけにする。
///
/// 引数: `handle` は切断するセッション。
async fn disconnect(handle: &Handle<ClientHandler>) {
    if let Err(err) = handle
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await
    {
        tracing::debug!("SSH の切断に失敗しました: {err}");
    }
}

/// 内側の段から順にすべて切断する。
///
/// 引数: `handles` は外側から並んだセッション。
async fn disconnect_all(handles: &[Arc<Handle<ClientHandler>>]) {
    for handle in handles.iter().rev() {
        disconnect(handle).await;
    }
}

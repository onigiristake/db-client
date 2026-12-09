use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use crate::error::{AppError, AppResult};

pub const PROMPT_EVENT: &str = "prompt";
pub const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KbdPrompt {
    pub prompt: String,
    pub echo: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PromptRequest {
    HostKey {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        other_types_known: bool,
    },
    Secret {
        title: String,
        message: String,
        allow_save: bool,
        save_default: bool,
    },
    KeyboardInteractive {
        host: String,
        name: String,
        instructions: String,
        prompts: Vec<KbdPrompt>,
    },
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PromptResponse {
    HostKey { accept: bool },
    Secret { value: String, save: bool },
    KeyboardInteractive { answers: Vec<String> },
    Cancel,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptEvent {
    pub id: String,
    pub context: String,
    pub request: PromptRequest,
}

type Emitter = Box<dyn Fn(&PromptEvent) -> AppResult<()> + Send + Sync>;

pub struct PromptHub {
    emit: Emitter,
    pending: Mutex<HashMap<String, oneshot::Sender<PromptResponse>>>,
}

impl PromptHub {
    /// 確認要求の送り先を指定して作る。
    ///
    /// 引数: `emit` はフロントへ確認要求を送る関数。
    /// 戻り値: 作成した仲介役。
    pub fn new(emit: impl Fn(&PromptEvent) -> AppResult<()> + Send + Sync + 'static) -> Self {
        Self {
            emit: Box::new(emit),
            pending: Mutex::new(HashMap::new()),
        }
    }

    /// フロントに確認を求め、応答を待つ。
    ///
    /// 引数: `context` は対象の接続名など画面に出す説明、`request` は確認の内容。
    /// 戻り値: 利用者の応答。取り消し・時間切れはエラー。
    pub async fn ask(&self, context: &str, request: PromptRequest) -> AppResult<PromptResponse> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.lock().insert(id.clone(), sender);
        let event = PromptEvent {
            id: id.clone(),
            context: context.to_owned(),
            request,
        };
        if let Err(err) = (self.emit)(&event) {
            self.lock().remove(&id);
            return Err(err);
        }
        match tokio::time::timeout(PROMPT_TIMEOUT, receiver).await {
            Ok(Ok(PromptResponse::Cancel)) | Ok(Err(_)) => Err(AppError::cancelled()),
            Ok(Ok(response)) => Ok(response),
            Err(_) => {
                self.lock().remove(&id);
                Err(AppError::timeout(format!(
                    "入力の待ち時間（{} 秒）を過ぎたため中止しました",
                    PROMPT_TIMEOUT.as_secs()
                )))
            }
        }
    }

    /// フロントからの応答を待っている処理へ渡す。
    ///
    /// 引数: `id` は確認要求の ID、`response` は応答。
    /// 戻り値: 待っている処理がなければ `NotFound`。
    pub fn respond(&self, id: &str, response: PromptResponse) -> AppResult<()> {
        let sender = self
            .lock()
            .remove(id)
            .ok_or_else(|| AppError::not_found("確認要求の期限が切れています"))?;
        sender
            .send(response)
            .map_err(|_| AppError::not_found("確認要求の期限が切れています"))
    }

    /// 待ち一覧のロックを取る。
    ///
    /// 戻り値: 待ち一覧へのガード。
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<PromptResponse>>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// 送った確認要求に応答すると、待っている処理へ届くことを確かめる。
    #[tokio::test]
    async fn ask_receives_response() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::unbounded_channel::<PromptEvent>();
        let hub = Arc::new(PromptHub::new(move |event| {
            event_tx.send(event.clone()).unwrap();
            Ok(())
        }));
        let responder = hub.clone();
        tokio::spawn(async move {
            let event = event_rx.recv().await.unwrap();
            assert_eq!(event.context, "prod");
            responder
                .respond(
                    &event.id,
                    PromptResponse::Secret {
                        value: "pw".into(),
                        save: true,
                    },
                )
                .unwrap();
        });
        let response = hub
            .ask(
                "prod",
                PromptRequest::Secret {
                    title: "t".into(),
                    message: "m".into(),
                    allow_save: true,
                    save_default: false,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            response,
            PromptResponse::Secret {
                value: "pw".into(),
                save: true
            }
        );
    }

    /// 取り消しの応答はエラーになり、未知の ID への応答は拒否されることを確かめる。
    #[tokio::test]
    async fn cancel_and_unknown_id() {
        let hub = Arc::new(PromptHub::new(|_| Ok(())));
        assert!(hub.respond("missing", PromptResponse::Cancel).is_err());

        let (event_tx, mut event_rx) = tokio::sync::mpsc::unbounded_channel::<PromptEvent>();
        let hub = Arc::new(PromptHub::new(move |event| {
            event_tx.send(event.clone()).unwrap();
            Ok(())
        }));
        let responder = hub.clone();
        tokio::spawn(async move {
            let event = event_rx.recv().await.unwrap();
            responder
                .respond(&event.id, PromptResponse::Cancel)
                .unwrap();
        });
        let err = hub
            .ask(
                "x",
                PromptRequest::HostKey {
                    host: "h".into(),
                    port: 22,
                    algorithm: "ssh-ed25519".into(),
                    fingerprint: "SHA256:abc".into(),
                    other_types_known: false,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::Cancelled);
    }

    /// フロントの JSON 応答を読めることを確かめる。
    #[test]
    fn deserializes_responses() {
        let response: PromptResponse =
            serde_json::from_str(r#"{"type":"keyboardInteractive","answers":["a","b"]}"#).unwrap();
        assert_eq!(
            response,
            PromptResponse::KeyboardInteractive {
                answers: vec!["a".into(), "b".into()]
            }
        );
        let response: PromptResponse =
            serde_json::from_str(r#"{"type":"hostKey","accept":true}"#).unwrap();
        assert_eq!(response, PromptResponse::HostKey { accept: true });
    }
}

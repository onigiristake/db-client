import { open } from "@tauri-apps/plugin-dialog";
import { ArrowDown, ArrowUp, FolderOpen, Plus, Trash2 } from "lucide-react";
import { errorMessage, type SshAuth, type SshHop } from "../../lib/ipc";
import { newId } from "../../lib/id";
import { toast } from "../../components/ui/toast";
import { DEFAULT_SSH_PORT } from "../../lib/defaults";
import { Button } from "../../components/ui/button";
import { Checkbox, Field, Input, Select } from "../../components/ui/field";

const CONFIG_METHOD = "config";

type HopMethod = SshAuth["method"] | typeof CONFIG_METHOD;

/**
 * 認証方式を切り替えたときの既定値を作る。
 *
 * @param method 認証方式
 * @returns 認証の設定
 */
function defaultAuth(method: SshAuth["method"]): SshAuth {
  switch (method) {
    case "key":
      return { method: "key", keyPath: "", savePassphrase: true };
    case "password":
      return { method: "password", savePassword: true };
    default:
      return { method: "agent" };
  }
}

/**
 * ホップの認証方式を返す。ssh config のホップは「ssh config に従う」とする。
 *
 * @param hop ホップ
 * @returns 認証方式
 */
function methodOf(hop: SshHop): HopMethod {
  return hop.kind === "config" ? CONFIG_METHOD : hop.auth.method;
}

/**
 * 認証方式を切り替えたホップを作る。「ssh config に従う」なら、ホストを ~/.ssh/config の Host 名として持つホップにする。
 * 手入力に戻すときは、ポートは既定値、ユーザーは空にする。
 *
 * @param hop 今のホップ
 * @param method 新しい認証方式
 * @returns 切り替えたホップ
 */
function withMethod(hop: SshHop, method: HopMethod): SshHop {
  const host = hop.kind === "config" ? hop.alias : hop.host;
  if (method === CONFIG_METHOD) return { kind: "config", id: hop.id, alias: host };
  if (hop.kind === "manual") return { ...hop, auth: defaultAuth(method) };
  return {
    kind: "manual",
    id: hop.id,
    host,
    port: DEFAULT_SSH_PORT,
    user: "",
    auth: defaultAuth(method),
  };
}

/**
 * 1 つの SSH ホップの入力欄。ホストと認証方式を選び、「ssh config に従う」のときはホストを ~/.ssh/config の Host 名として扱い、
 * ポート・ユーザー・鍵は接続するときに ~/.ssh/config から読む（編集中は読まない）。
 *
 * @param props ホップ・変更時の処理
 * @returns ホップの入力欄
 */
function HopFields({ hop, onChange }: { hop: SshHop; onChange: (hop: SshHop) => void }) {
  /**
   * 鍵ファイルを選ぶ。
   */
  const pickKey = async () => {
    let path: string | null;
    try {
      path = await open({ multiple: false, directory: false, title: "秘密鍵ファイルを選択" });
    } catch (error) {
      toast.error(`ファイルを選択できません: ${errorMessage(error)}`);
      return;
    }
    if (typeof path === "string" && hop.kind === "manual" && hop.auth.method === "key") {
      onChange({ ...hop, auth: { ...hop.auth, keyPath: path } });
    }
  };

  return (
    <div className="grid grid-cols-6 gap-2">
      <Field
        label="ホスト"
        className="col-span-4"
        hint={
          hop.kind === "config"
            ? "~/.ssh/config の Host 名を入力します。HostName・User・Port・IdentityFile・ProxyJump は、接続するときに ~/.ssh/config から読みます"
            : undefined
        }
      >
        <Input
          value={hop.kind === "config" ? hop.alias : hop.host}
          placeholder={hop.kind === "config" ? "bastion" : undefined}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) =>
            onChange(
              hop.kind === "config"
                ? { ...hop, alias: event.target.value }
                : { ...hop, host: event.target.value },
            )
          }
        />
      </Field>
      <Field label="認証方式" className="col-span-2">
        <Select
          value={methodOf(hop)}
          onChange={(event) => onChange(withMethod(hop, event.target.value as HopMethod))}
        >
          <option value={CONFIG_METHOD}>ssh config に従う</option>
          <option value="agent">ssh-agent</option>
          <option value="key">鍵ファイル</option>
          <option value="password">パスワード</option>
        </Select>
      </Field>
      {hop.kind === "manual" && (
        <>
          <Field label="ポート" className="col-span-2">
            <Input
              type="number"
              value={hop.port}
              onChange={(event) => onChange({ ...hop, port: Number(event.target.value) || 0 })}
            />
          </Field>
          <Field label="ユーザー" className="col-span-4">
            <Input
              value={hop.user}
              onChange={(event) => onChange({ ...hop, user: event.target.value })}
            />
          </Field>
        </>
      )}
      {hop.kind === "manual" && hop.auth.method === "key" && (
        <>
          <Field label="鍵ファイル" className="col-span-6">
            <div className="flex gap-1">
              <Input
                value={hop.auth.keyPath}
                placeholder="~/.ssh/id_ed25519"
                onChange={(event) =>
                  hop.auth.method === "key" &&
                  onChange({ ...hop, auth: { ...hop.auth, keyPath: event.target.value } })
                }
              />
              <Button size="icon" title="選択" onClick={() => void pickKey()}>
                <FolderOpen size={14} />
              </Button>
            </div>
          </Field>
          <div className="col-span-6">
            <Checkbox
              checked={hop.auth.savePassphrase}
              onChange={(checked) =>
                hop.auth.method === "key" &&
                onChange({ ...hop, auth: { ...hop.auth, savePassphrase: checked } })
              }
              label="パスフレーズをキーチェーンに保存する（初回の接続時に入力）"
            />
          </div>
        </>
      )}
      {hop.kind === "manual" && hop.auth.method === "password" && (
        <div className="col-span-6">
          <Checkbox
            checked={hop.auth.savePassword}
            onChange={(checked) =>
              hop.auth.method === "password" &&
              onChange({ ...hop, auth: { ...hop.auth, savePassword: checked } })
            }
            label="パスワードをキーチェーンに保存する（初回の接続時に入力）"
          />
        </div>
      )}
    </div>
  );
}

/**
 * 多段 SSH のホップを編集する。編集中は ~/.ssh/config を読まず、Host が見つからないなどの問題は
 * 接続テストか接続のときにエラーとして出す。
 *
 * @param props ホップの並び・変更時の処理
 * @returns SSH の設定欄
 */
export function SshHopsEditor({
  hops,
  onChange,
}: {
  hops: SshHop[];
  onChange: (hops: SshHop[]) => void;
}) {
  /**
   * ホップを 1 つ書き換える。
   *
   * @param index 位置
   * @param hop 新しいホップ
   */
  const replace = (index: number, hop: SshHop) =>
    onChange(hops.map((h, i) => (i === index ? hop : h)));

  /**
   * ホップを上下に入れ替える。
   *
   * @param index 位置
   * @param delta 移動量（-1 か 1）
   */
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= hops.length) return;
    const next = [...hops];
    [next[index], next[target]] = [next[target]!, next[index]!];
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted">
        上から順に踏み台を経由します。認証方式を「ssh config に従う」にすると、ホストを
        ~/.ssh/config の Host 名として扱い、1 段目ならその ProxyJump も展開します。SSH
        を使う場合、「一般」のホストは最後の踏み台から見た DB のアドレスです。
      </p>
      {hops.map((hop, index) => (
        <div key={hop.id} className="border border-border p-3">
          <div className="mb-2 flex items-center gap-1">
            <span className="text-xs font-semibold">{index + 1} 段目</span>
            <div className="flex-1" />
            <Button
              size="icon"
              variant="ghost"
              title="上へ"
              disabled={index === 0}
              onClick={() => move(index, -1)}
            >
              <ArrowUp size={14} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              title="下へ"
              disabled={index === hops.length - 1}
              onClick={() => move(index, 1)}
            >
              <ArrowDown size={14} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              title="削除"
              onClick={() => onChange(hops.filter((_, i) => i !== index))}
            >
              <Trash2 size={14} />
            </Button>
          </div>
          <HopFields hop={hop} onChange={(next) => replace(index, next)} />
        </div>
      ))}
      <div>
        <Button
          size="sm"
          onClick={() => onChange([...hops, { kind: "config", id: newId(), alias: "" }])}
        >
          <Plus size={14} />
          踏み台を追加
        </Button>
      </div>
    </div>
  );
}

import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { api, errorMessage, onPrompt, type PromptEvent, type PromptResponse } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { useModalWindow } from "../../stores/modalWindow";
import { isImeComposing } from "../../lib/ime";

/**
 * 1 件の確認要求に応じたダイアログ。
 *
 * @param props 確認要求と応答を返す処理
 * @returns ダイアログ
 */
function PromptDialog({
  event,
  onRespond,
}: {
  event: PromptEvent;
  onRespond: (response: PromptResponse) => void;
}) {
  const request = event.request;
  const [secret, setSecret] = useState("");
  const [save, setSave] = useState(request.type === "secret" ? request.saveDefault : false);
  const [answers, setAnswers] = useState<string[]>(
    request.type === "keyboardInteractive" ? request.prompts.map(() => "") : [],
  );
  /**
   * 入力を取り消したことを返す。
   */
  const cancel = () => onRespond({ type: "cancel" });

  if (request.type === "hostKey") {
    return (
      <Dialog
        open
        dismissible={false}
        onOpenChange={() => undefined}
        title="ホスト鍵の確認"
        description={`接続: ${event.context}`}
        footer={
          <>
            <Button onClick={() => onRespond({ type: "hostKey", accept: false })}>
              接続しない
            </Button>
            <Button variant="primary" onClick={() => onRespond({ type: "hostKey", accept: true })}>
              信頼して接続
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex gap-2">
            <ShieldAlert className="shrink-0 text-warning" size={20} />
            <p>
              <span className="font-mono">
                {request.host}:{request.port}
              </span>{" "}
              のホスト鍵はまだ登録されていません。指紋がサーバ管理者から聞いたものと一致するか確かめてください。
            </p>
          </div>
          <Field label="鍵の種類">
            <div className="selectable font-mono text-xs">{request.algorithm}</div>
          </Field>
          <Field label="指紋（SHA256）">
            <div className="selectable bg-panel p-2 font-mono text-xs break-all">
              {request.fingerprint}
            </div>
          </Field>
          {request.otherTypesKnown && (
            <p className="text-xs text-warning">
              このホストには別の種類の鍵が登録されています。サーバの設定変更でないか確かめてください。
            </p>
          )}
          <p className="text-xs text-muted">
            信頼すると、アプリ専用の known_hosts に保存します（~/.ssh/known_hosts は変更しません）。
          </p>
        </div>
      </Dialog>
    );
  }

  if (request.type === "secret") {
    return (
      <Dialog
        open
        dismissible={false}
        onOpenChange={() => undefined}
        title={request.title}
        description={`接続: ${event.context}`}
        className="w-[440px]"
        footer={
          <>
            <Button onClick={cancel}>キャンセル</Button>
            <Button
              variant="primary"
              onClick={() => onRespond({ type: "secret", value: secret, save })}
            >
              OK
            </Button>
          </>
        }
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(formEvent) => {
            formEvent.preventDefault();
            onRespond({ type: "secret", value: secret, save });
          }}
        >
          <p className="text-sm break-all">{request.message}</p>
          <Input
            type="password"
            autoFocus
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          {request.allowSave && (
            <Checkbox checked={save} onChange={setSave} label="OS のキーチェーンに保存する" />
          )}
        </form>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      dismissible={false}
      onOpenChange={() => undefined}
      title={request.name || "追加の認証"}
      description={`接続: ${event.context}（${request.host}）`}
      className="w-[440px]"
      footer={
        <>
          <Button onClick={cancel}>キャンセル</Button>
          <Button
            variant="primary"
            onClick={() => onRespond({ type: "keyboardInteractive", answers })}
          >
            OK
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(formEvent) => {
          formEvent.preventDefault();
          onRespond({ type: "keyboardInteractive", answers });
        }}
      >
        {request.instructions && (
          <p className="text-sm whitespace-pre-wrap">{request.instructions}</p>
        )}
        {request.prompts.map((prompt, index) => (
          <Field key={`${index}-${prompt.prompt}`} label={prompt.prompt}>
            <Input
              type={prompt.echo ? "text" : "password"}
              autoFocus={index === 0}
              value={answers[index] ?? ""}
              onChange={(e) =>
                setAnswers((current) => current.map((v, i) => (i === index ? e.target.value : v)))
              }
              onKeyDown={(event) => {
                if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
              }}
            />
          </Field>
        ))}
        <button type="submit" className="hidden" />
      </form>
    </Dialog>
  );
}

/**
 * Rust からの確認要求（ホスト鍵・パスワード・追加の認証）を順に表示し、応答を返す。
 * 確認要求はすべてのウィンドウに届くので、メインのウィンドウでは、別ウィンドウ（設定・接続の編集）を開いている間に
 * 届いたものは出さない（別ウィンドウのほうで出す）。
 *
 * @returns 確認ダイアログ
 */
export function PromptHost() {
  const [queue, setQueue] = useState<PromptEvent[]>([]);

  useEffect(() => {
    const unlisten = onPrompt((event) => {
      if (useModalWindow.getState().open) return;
      setQueue((current) => [...current, event]);
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, []);

  const current = queue[0];
  if (!current) return null;

  /**
   * 応答を返し、次の確認要求へ進む。
   *
   * @param response 応答
   */
  const respond = (response: PromptResponse) => {
    setQueue((items) => items.slice(1));
    api.promptRespond(current.id, response).catch((error) => toast.error(errorMessage(error)));
  };

  return <PromptDialog key={current.id} event={current} onRespond={respond} />;
}

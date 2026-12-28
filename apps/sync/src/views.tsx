/** @jsxImportSource hono/jsx */
import { brandFontsCss } from '@openparley/brand';
import type { Child } from 'hono/jsx';

const STYLE = `${brandFontsCss()}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#14181f;background:#fbf7ee;accent-color:#2c7f6b}
.logo{display:block}.logo img{display:block;height:30px;width:auto}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}h1{font-size:24px;margin:0 0 16px}h2{font-size:18px;margin:32px 0 12px}
a{color:#1f5a4c}code,pre{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:#f3ecdc;border-radius:4px;padding:1px 4px}
pre{padding:10px;white-space:pre-wrap;word-break:break-all}
section,.box{background:#fff;border:1px solid #e7dec9;border-radius:20px;padding:16px;margin:0 0 12px;box-shadow:0 8px 24px -8px rgb(90 67 16 / 0.08)}
label{display:block;font-weight:600;margin:12px 0 4px}input,select,textarea{font:inherit;width:100%;padding:8px 10px;border:1px solid #cfc3a8;border-radius:12px;background:#fff}
input:focus,select:focus,textarea:focus{outline:none;border-color:#2c7f6b;box-shadow:0 0 0 0.5px #2c7f6b}
textarea{min-height:64px}button{font:inherit;font-weight:700;padding:8px 16px;border-radius:999px;border:1px solid #2c7f6b;background:#2c7f6b;color:#fff;cursor:pointer;margin-top:12px}
button.secondary{background:#fff;color:#14181f;border-color:#cfc3a8}button.danger{background:#fff;color:#c2553c;border-color:#e8846b}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row>*{margin:0}.muted{color:#5e6672}.inline{display:inline}.check{display:flex;gap:6px;align-items:center;font-weight:400}.check input{width:auto}
.error{background:#fbe6df;border:1px solid #e8846b;color:#14181f;padding:10px 12px;border-radius:12px}.ok{background:#ddf1ea;border:1px solid #7cc7b2;padding:10px 12px;border-radius:12px}
fieldset{border:0;padding:0;margin:12px 0 0}legend{font-weight:600;padding:0;margin:0 0 4px}fieldset .check{display:block;margin:4px 0}fieldset .check input{margin:0 6px 0 0}
summary{cursor:pointer;margin:12px 0 0;color:#1f5a4c}details pre{margin:8px 0 0;word-break:normal;overflow-wrap:anywhere}
details.box>summary,section>details>summary{margin:0}details.box[open]>summary{margin-bottom:12px}.setting{padding:0}.setting>summary{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 16px;margin:0;color:inherit;list-style:none}.setting>summary::-webkit-details-marker{display:none}.setting>summary .action,.setting .action{color:#1f5a4c;font-weight:700;white-space:nowrap}.setting>div{padding:0 16px 16px}.setting[open]>summary{border-bottom:1px solid #e7dec9}
.copy{display:flex;gap:8px;align-items:center}.copy pre{flex:1;min-width:0;margin:0;word-break:normal;overflow-wrap:anywhere}.copy button{margin:0;flex:none}td.actions{text-align:right;width:1%;white-space:nowrap}td.actions form,td.actions details{display:inline-block;margin-left:8px}td.actions button{margin:0}tr:first-child td{border-top:0}
header{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}table{width:100%;border-collapse:collapse}td{padding:8px 4px;border-top:1px solid #e7dec9;vertical-align:middle}
a.button{display:inline-block;font-weight:700;padding:8px 16px;border-radius:999px;border:1px solid #2c7f6b;background:#2c7f6b;color:#fff;text-decoration:none}a.button.github{background:#14181f;border-color:#14181f}a.button.secondary{background:#fff;color:#14181f;border-color:#cfc3a8}
.hint{margin:0 0 6px;font-size:14px}.notice{background:#f3ecdc;border:1px solid #e7dec9;padding:10px 12px;border-radius:12px;margin:0 0 12px}.ok+.notice{margin-top:8px}button.link{white-space:normal;background:none;border:0;padding:0;margin:0;color:#1f5a4c;font-weight:400;text-decoration:underline}
`;

export const COPY_SCRIPT = `document.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-copy]');
  const source = button && document.getElementById(button.dataset.copy);
  if (!source) return;
  button.dataset.label ??= button.textContent;
  navigator.clipboard.writeText(source.textContent).then(
    () => { button.textContent = 'Copied'; setTimeout(() => { button.textContent = button.dataset.label; }, 1500); },
    () => { source.closest('details')?.setAttribute('open', ''); },
  );
});`;

/** `aside` sits in the header next to the logo (e.g. the signed-in user and Sign out). */
export function Page({ title, aside, head, children }: { title: string; aside?: Child; head?: Child; children: Child }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="referrer" content="same-origin" />
        <meta name="robots" content="noindex" />
        <title>{title} · OpenParley</title>
        <link rel="icon" href="/brand/favicon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/brand/apple-touch-icon.png" />
        <style dangerouslySetInnerHTML={{ __html: STYLE }} />
        {head}
      </head>
      <body>
        <main>
          <header>
            <a class="logo" href="/">
              <img src="/brand/logo-light.svg" alt="OpenParley" width="124" height="30" />
            </a>
            {aside}
          </header>
          {children}
        </main>
      </body>
    </html>
  );
}

export function Message({ title, children }: { title: string; children: Child }) {
  return (
    <Page title={title}>
      <h1>{title}</h1>
      <p>{children}</p>
    </Page>
  );
}

export function ErrorBox({ error }: { error?: string }) {
  return error ? (
    <p class="error" role="alert">
      {error}
    </p>
  ) : null;
}


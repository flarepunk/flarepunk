import { useEffect, useRef } from "react";

const maxLog = 80_000;
const maxBody = 1_200;
const secretJson =
  /("(?:access_token|refresh_token|id_token|client_secret|password|secret|token)"\s*:\s*")[^"]*"/gi;

export function NetLog() {
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const native = window.fetch.bind(window);
    const pre = preRef.current;
    let log = "";

    function write(chunk: string) {
      log += (log ? "\n" : "") + chunk;
      if (log.length > maxLog) log = log.slice(log.length - maxLog);
      if (pre) pre.textContent = log;
    }

    async function patched(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      const url = new URL(request.url, window.location.origin);
      const path = `${request.method} ${url.pathname}${url.search}`;
      let sent = "";
      if (request.method !== "GET" && request.method !== "HEAD") {
        sent = clip(redact(await request.clone().text().catch(() => "")));
      }
      try {
        const response = await native(input, init);
        const copy = response.clone();
        void copy.text().then(
          (body) => write(line(path, sent, String(response.status), body)),
          () => write(line(path, sent, String(response.status), "")),
        );
        return response;
      } catch (reason) {
        const failed =
          reason instanceof DOMException && reason.name === "AbortError"
            ? "aborted"
            : reason instanceof Error
              ? reason.message
              : "failed";
        write(line(path, sent, failed, ""));
        throw reason;
      }
    }

    window.fetch = patched as typeof fetch;
    return () => {
      window.fetch = native;
    };
  }, []);

  return (
    <div className="fp-start-netlog" aria-hidden>
      <pre ref={preRef} />
    </div>
  );
}

function line(path: string, sent: string, status: string, body: string) {
  return [path, sent, status, clip(redact(body))].filter(Boolean).join(" ");
}

function redact(value: string) {
  return value.replace(secretJson, "$1[redacted]\"");
}

function clip(value: string) {
  if (value.length <= maxBody) return value;
  return `${value.slice(0, maxBody)}…`;
}

import { Button } from "@cloudflare/kumo/components/button";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text } from "@cloudflare/kumo/components/text";
import { ArrowUUpLeftIcon, CopyIcon, DownloadSimpleIcon, FileIcon, FilmStripIcon, FolderSimpleIcon, GearIcon, ImageIcon, LinkSimpleIcon, PlusIcon, SpeakerHighIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { connectR2Bucket, connectR2Objects, connectStorageBuckets, type R2List, type R2ObjectRow, type StorageBucket } from "../../connect-api.ts";
import { downloadMedia, r2ObjectMedia } from "../../authorized-media.ts";
import { useAuthorizedObjectUrl } from "../../authorized-media.tsx";
import { useNavigate } from "../../shell/link.tsx";
import { Panel, Skeleton } from "../overview/parts.tsx";
import { ErrorText } from "../page.tsx";

type Section = "objects" | "metrics" | "settings";

const sections: { id: Section; label: string }[] = [
  { id: "objects", label: "Objects" },
  { id: "metrics", label: "Metrics" },
  { id: "settings", label: "Settings" },
];

const IMAGE_CAP = 15_000_000;
const AUDIO_CAP = 30_000_000;
const VIDEO_CAP = 80_000_000;
const TEXT_CAP = 32 * 1024;

export function BucketBrowser({ name, search }: { name: string; search: string }) {
  const params = new URLSearchParams(search);
  const prefix = params.get("prefix") ?? "";
  const jurisdiction = params.get("jurisdiction") ?? "";
  const [bucket, setBucket] = useState<StorageBucket | null>(null);
  const [scripts, setScripts] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [section, setSection] = useState<Section>("objects");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setBucket(null);
    setScripts([]);
    void Promise.allSettled([
      connectR2Bucket(name, jurisdiction),
      connectStorageBuckets(),
    ]).then(([detail, catalog]) => {
      if (cancelled) return;
      if (catalog.status === "fulfilled" && !catalog.value.buckets.some((row) => row.name === name)) {
        setBucket(null);
        setScripts([]);
        setError("not_found");
        return;
      }
      if (detail.status === "fulfilled") setBucket(detail.value);
      else setError(detail.reason instanceof Error ? detail.reason.message : "load_failed");
      if (catalog.status === "fulfilled") {
        const match = catalog.value.buckets.find((row) => row.name === name);
        setScripts(match?.scripts ?? []);
      }
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [name, jurisdiction]);

  const unauthorized = error === "r2_unauthorized";

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex max-w-3xl flex-col gap-1">
          <Text variant="heading" size="lg" as="h1">
            {name}
          </Text>
          {loading && !bucket ? <Skeleton className="mt-1 h-4 w-64" /> : <Text variant="secondary">{headerLine(bucket, scripts, loading, unauthorized, error === "not_found")}</Text>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" icon={<GearIcon />} onClick={() => setSection("settings")}>
            Settings
          </Button>
          <Button variant="primary" icon={<PlusIcon />} disabled>
            Upload
          </Button>
        </div>
      </div>

      <Tabs
        variant="underline"
        value={section}
        onValueChange={(value) => {
          if (sections.some((item) => item.id === value)) setSection(value as Section);
        }}
        tabs={sections.map((item) => ({ value: item.id, label: item.label }))}
      />

      {section === "objects" ? (
        <Objects name={name} prefix={prefix} jurisdiction={bucket?.jurisdiction || jurisdiction} publicHost={bucket?.publicHost ?? null} denied={unauthorized} hold={loading} blocked={error === "not_found"} />
      ) : null}
      {section === "metrics" ? <Metrics bucket={bucket} denied={unauthorized} /> : null}
      {section === "settings" ? <Settings name={name} bucket={bucket} scripts={scripts} loading={loading} denied={unauthorized} /> : null}
      <ErrorText>{notice(error)}</ErrorText>
    </div>
  );
}

function Objects({
  name,
  prefix,
  jurisdiction,
  publicHost,
  denied,
  hold,
  blocked,
}: {
  name: string;
  prefix: string;
  jurisdiction: string;
  publicHost: string | null;
  denied: boolean;
  hold: boolean;
  blocked: boolean;
}) {
  const go = useNavigate();
  const [pages, setPages] = useState<R2List[]>([]);
  const [cursor, setCursor] = useState("");
  const [scope, setScope] = useState(`${name}\n${prefix}\n${jurisdiction}`);
  const [filter, setFilter] = useState("");
  const [selectedKey, setSelectedKey] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const nextScope = `${name}\n${prefix}\n${jurisdiction}`;
  if (scope !== nextScope) {
    setScope(nextScope);
    setPages([]);
    setCursor("");
    setSelectedKey("");
    setFilter("");
  }

  useEffect(() => {
    if (denied || hold || blocked) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    void connectR2Objects(name, { prefix, cursor, jurisdiction })
      .then((result) => {
        if (cancelled) return;
        setPages((current) => cursor ? [...current, result] : [result]);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        const code = reason instanceof Error ? reason.message : "load_failed";
        if (code === "cursor_expired") {
          setPages([]);
          setCursor("");
          setError("This page expired. Showing the first page.");
          return;
        }
        setError(code);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [name, prefix, jurisdiction, cursor, denied, hold, blocked]);

  const folders = useMemo(() => unique(pages.flatMap((page) => page.folders)), [pages]);
  const objects = useMemo(() => {
    const seen = new Set<string>();
    const rows: R2ObjectRow[] = [];
    for (const page of pages) {
      for (const object of page.objects) {
        if (seen.has(object.key)) continue;
        seen.add(object.key);
        rows.push(object);
      }
    }
    return rows;
  }, [pages]);
  const needle = filter.trim().toLowerCase();
  const shownFolders = folders.filter((folder) => !needle || folder.toLowerCase().includes(needle));
  const shownObjects = objects.filter((object) => !needle || object.key.toLowerCase().includes(needle));
  const selected = objects.find((object) => object.key === selectedKey) ?? null;
  const next = pages.at(-1)?.cursor ?? null;
  const truncated = pages.at(-1)?.truncated ?? false;
  const waiting = !denied && !blocked && !error && pages.length === 0;

  function openPrefix(nextPrefix: string) {
    const params = new URLSearchParams();
    if (jurisdiction && jurisdiction !== "default") params.set("jurisdiction", jurisdiction);
    if (nextPrefix) params.set("prefix", nextPrefix);
    const query = params.toString();
    go(`/storage/r2/${encodeURIComponent(name)}${query ? `?${query}` : ""}`);
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <PathBar name={name} prefix={prefix} onOpen={openPrefix} />
        <input
          value={filter}
          placeholder="Filter this folder"
          aria-label="Filter this folder"
          onChange={(event) => setFilter(event.target.value)}
          className="h-8 w-full max-w-xs rounded-md border border-kumo-line bg-kumo-control px-2 text-sm text-kumo-default"
        />
        <Button variant="secondary" size="sm" icon={<PlusIcon />} disabled>
          New folder
        </Button>
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-3">
        <Panel>
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Name</Table.Head>
                  <Table.Head>Type</Table.Head>
                  <Table.Head>Size</Table.Head>
                  <Table.Head>Last modified</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {denied ? (
                  <Table.Row>
                    <Table.Cell colSpan={4}>
                      <Text variant="secondary" size="sm">Reconnect Cloudflare to list objects.</Text>
                    </Table.Cell>
                  </Table.Row>
                ) : waiting ? (
                  Array.from({ length: 4 }, (_, index) => (
                    <Table.Row key={index}>
                      <Table.Cell><Skeleton className="h-4 w-40" /></Table.Cell>
                      <Table.Cell><Skeleton className="h-4 w-16" /></Table.Cell>
                      <Table.Cell><Skeleton className="h-4 w-12" /></Table.Cell>
                      <Table.Cell><Skeleton className="h-4 w-24" /></Table.Cell>
                    </Table.Row>
                  ))
                ) : blocked ? (
                  <Table.Row>
                    <Table.Cell colSpan={4}><Text variant="secondary" size="sm">{notice("not_found")}</Text></Table.Cell>
                  </Table.Row>
                ) : error && pages.length === 0 ? (
                  <Table.Row>
                    <Table.Cell colSpan={4}><Text variant="secondary" size="sm">{notice(error)}</Text></Table.Cell>
                  </Table.Row>
                ) : (
                  <>
                    {prefix ? (
                      <Table.Row>
                        <Table.Cell colSpan={4}>
                          <button type="button" className="inline-flex items-center gap-2 text-left text-[13px] text-kumo-default" onClick={() => openPrefix(parentPrefix(prefix) ?? "")}>
                            <ArrowUUpLeftIcon size={14} />
                            .. <span className="text-kumo-subtle">Up one level</span>
                          </button>
                        </Table.Cell>
                      </Table.Row>
                    ) : null}
                    {shownFolders.map((folder) => (
                      <Table.Row key={folder}>
                        <Table.Cell>
                          <button type="button" className="inline-flex max-w-full items-center gap-2 text-left text-[13px] text-kumo-default" onClick={() => openPrefix(folder)}>
                            <FolderSimpleIcon size={14} className="shrink-0" />
                            <span className="truncate">{displayName(folder, prefix)}</span>
                          </button>
                        </Table.Cell>
                        <Table.Cell>Folder</Table.Cell>
                        <Table.Cell>—</Table.Cell>
                        <Table.Cell>—</Table.Cell>
                      </Table.Row>
                    ))}
                    {shownObjects.map((object) => (
                      <Table.Row key={object.key} className={object.key === selectedKey ? "bg-kumo-tint" : undefined}>
                        <Table.Cell>
                          <button type="button" className="inline-flex max-w-full items-center gap-2 text-left text-[13px] text-kumo-default" onClick={() => setSelectedKey(object.key)}>
                            <ObjectIcon object={object} />
                            <span className="truncate">{displayName(object.key, prefix)}</span>
                          </button>
                        </Table.Cell>
                        <Table.Cell>{typeLabel(object)}</Table.Cell>
                        <Table.Cell>{object.size === null ? "—" : formatBytes(object.size)}</Table.Cell>
                        <Table.Cell>{formatWhen(object.lastModified)}</Table.Cell>
                      </Table.Row>
                    ))}
                    {!loading && shownFolders.length === 0 && shownObjects.length === 0 ? (
                      <Table.Row>
                        <Table.Cell colSpan={4}><Text variant="secondary" size="sm">This folder is empty.</Text></Table.Cell>
                      </Table.Row>
                    ) : null}
                  </>
                )}
              </Table.Body>
            </Table>
          </div>
        </Panel>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Text variant="secondary" size="sm">
            {waiting ? "Loading" : `Showing ${shownFolders.length + shownObjects.length}${truncated ? " · more available" : ""}`}
          </Text>
          {truncated && next ? (
            <Button variant="secondary" size="sm" disabled={loading} onClick={() => setCursor(next)}>
              {loading ? "Loading" : "Load 100 more"}
            </Button>
          ) : null}
        </div>
        <ErrorText>{pages.length > 0 ? notice(error) : ""}</ErrorText>
        </div>
        <Preview bucket={name} jurisdiction={jurisdiction} object={selected} publicHost={publicHost} />
      </div>
    </div>
  );
}

function PathBar({ name, prefix, onOpen }: { name: string; prefix: string; onOpen: (prefix: string) => void }) {
  const parts = prefix.split("/").filter(Boolean);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 text-[13px]">
      <button type="button" className="font-medium text-kumo-default" onClick={() => onOpen("")}>{name}</button>
      {parts.map((part, index) => {
        const next = `${parts.slice(0, index + 1).join("/")}/`;
        return (
          <span key={next} className="inline-flex items-center gap-1">
            <span className="text-kumo-subtle">/</span>
            <button type="button" className="text-kumo-default" onClick={() => onOpen(next)}>{part}</button>
          </span>
        );
      })}
      <button
        type="button"
        className="ml-1 text-kumo-subtle"
        aria-label="Copy prefix"
        onClick={() => void navigator.clipboard.writeText(prefix)}
      >
        <CopyIcon size={13} />
      </button>
    </div>
  );
}

function Preview({
  bucket,
  jurisdiction,
  object,
  publicHost,
}: {
  bucket: string;
  jurisdiction: string;
  object: R2ObjectRow | null;
  publicHost: string | null;
}) {
  const [dimensions, setDimensions] = useState("");
  const [text, setText] = useState("");
  const [imageLoaded, setImageLoaded] = useState("");
  const previewText = Boolean(object && !object.ssec && isText(object) && (object.size ?? 0) <= TEXT_CAP);
  // The object bytes: a blob URL fetched with the runtime's bearer, which an `<img>` cannot send itself.
  const objectMedia = object ? r2ObjectMedia(bucket, object.key, false, jurisdiction) : null;
  const { url } = useAuthorizedObjectUrl(objectMedia);
  useEffect(() => {
    setDimensions("");
    setText("");
    if (!url || !previewText) return;
    let cancelled = false;
    void fetch(url)
      .then(async (response) => {
        if (!response.ok) return "";
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, TEXT_CAP));
      })
      .then((value) => {
        if (!cancelled) setText(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [url, previewText]);

  if (!object) {
    return (
      <Panel className="p-4">
        <Text size="sm" bold>Object details</Text>
        <Text variant="secondary" size="xs">Select an object to preview it.</Text>
      </Panel>
    );
  }

  const download = r2ObjectMedia(bucket, object.key, true, jurisdiction);
  const published = publicHost ? `https://${publicHost}/${object.key.split("/").map(encodeURIComponent).join("/")}` : null;
  const kind = previewKind(object);
  const imageShown = imageLoaded === url && url !== "";

  return (
    <Panel className="p-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-0.5">
          <Text size="sm" bold>Object details</Text>
          <Text variant="secondary" size="xs">
            {typeLabel(object)}
            {object.size !== null ? ` · ${formatBytes(object.size)}` : ""}
            {dimensions ? ` · ${dimensions}` : ""}
          </Text>
        </div>
        {object.ssec ? <Text variant="secondary" size="sm">This object uses a customer-supplied key. It cannot be previewed.</Text> : null}
        {!object.ssec && kind === "image" && (object.size ?? 0) <= IMAGE_CAP ? (
          <div className="relative flex h-48 w-full items-center justify-center overflow-hidden rounded-md bg-kumo-fill">
            {imageShown ? null : <Skeleton className="absolute inset-0 h-full w-full" />}
            {url ? (
              <img
                src={url}
                alt=""
                className={`max-h-48 w-full object-contain ${imageShown ? "" : "invisible"}`}
                onLoad={(event) => {
                  setImageLoaded(url);
                  setDimensions(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`);
                }}
                onError={() => setImageLoaded(url)}
              />
            ) : null}
          </div>
        ) : null}
        {!object.ssec && kind === "image" && (object.size ?? 0) > IMAGE_CAP ? <Text variant="secondary" size="sm">Image is too large to preview here.</Text> : null}
        {!object.ssec && kind === "audio" && (object.size ?? 0) <= AUDIO_CAP && url ? <audio controls preload="metadata" src={url} className="w-full" /> : null}
        {!object.ssec && kind === "video" && (object.size ?? 0) <= VIDEO_CAP && url ? <video controls preload="metadata" src={url} className="max-h-48 w-full rounded-md bg-black" /> : null}
        {!object.ssec && (kind === "audio" || kind === "video") && (object.size ?? 0) > (kind === "audio" ? AUDIO_CAP : VIDEO_CAP) ? (
          <Text variant="secondary" size="sm">File is too large to preview here. Download it instead.</Text>
        ) : null}
        {!object.ssec && kind === "text" && text ? <pre className="max-h-48 overflow-auto rounded-md bg-kumo-fill p-2 font-mono text-xs text-kumo-default">{text}</pre> : null}
        <Facts
          rows={[
            ["Key", object.key],
            ["Content-Type", object.contentType || "Unavailable"],
            ["Last modified", formatWhen(object.lastModified)],
            ["Storage class", object.storageClass || "Unavailable"],
            ["Cache-Control", object.cacheControl || "Unavailable"],
            ["ETag", object.etag || "Unavailable"],
            ["URL", published || "Private"],
            ...Object.entries(object.customMetadata).slice(0, 6).map(([key, value]) => [key, value] as [string, string]),
          ]}
        />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md border border-kumo-line px-2 py-1 text-xs text-kumo-default"
            onClick={() => {
              // The runtime needs the bearer, which only a fetch can send, so the bytes become a blob URL first.
              void downloadMedia(download, object.key.split("/").pop() ?? "").catch(() => {});
            }}
          >
            <DownloadSimpleIcon size={13} /> Download
          </button>
          <button type="button" className="inline-flex items-center gap-1 rounded-md border border-kumo-line px-2 py-1 text-xs text-kumo-default" disabled={!published} onClick={() => published && void navigator.clipboard.writeText(published)}>
            <LinkSimpleIcon size={13} /> Copy URL
          </button>
          <button type="button" className="inline-flex items-center gap-1 rounded-md border border-kumo-line px-2 py-1 text-xs text-kumo-default" onClick={() => void navigator.clipboard.writeText(object.key)}>
            <CopyIcon size={13} /> Copy key
          </button>
        </div>
      </div>
    </Panel>
  );
}

function Metrics({ bucket, denied }: { bucket: StorageBucket | null; denied: boolean }) {
  return (
    <Panel className="p-4">
      <div className="flex max-w-xl flex-col gap-3">
        <Text size="sm" bold>Bucket metrics</Text>
        <Facts
          rows={[
            ["Requests · 24h", count(bucket?.requests24h)],
            ["Objects", count(bucket?.objectCount)],
            ["Size", bucket?.payloadSize === null || bucket?.payloadSize === undefined ? "Unavailable" : formatBytes(bucket.payloadSize)],
            ["Downloaded · 24h", bucket?.bytesDownload === null || bucket?.bytesDownload === undefined ? "Unavailable" : formatBytes(bucket.bytesDownload)],
            ["Uploaded · 24h", bucket?.bytesUpload === null || bucket?.bytesUpload === undefined ? "Unavailable" : formatBytes(bucket.bytesUpload)],
          ]}
        />
        <Text variant="secondary" size="xs">
          {denied ? "Reconnect Cloudflare to read R2 metrics." : "Counts come from GraphQL analytics and can lag the object list. Bandwidth excludes transfers under 100 KiB."}
        </Text>
      </div>
    </Panel>
  );
}

function Settings({ name, bucket, scripts, loading, denied }: { name: string; bucket: StorageBucket | null; scripts: string[]; loading: boolean; denied: boolean }) {
  const command = safeBucket(name) ? `npx wrangler r2 object list ${name}` : "npx wrangler r2 object list";
  return (
    <Panel className="p-4">
      <div className="flex max-w-xl flex-col gap-3">
        <Text size="sm" bold>Bucket settings</Text>
        <Facts
          rows={[
            ["Name", name],
            ["Bindings", loading ? "Loading" : scripts.length === 0 ? "No bindings" : scripts.join(", ")],
            ["Jurisdiction", bucket?.jurisdiction || "Unavailable"],
            ["Location", bucket?.location?.toUpperCase() || "Unavailable"],
            ["Storage class", bucket?.storageClass || "Unavailable"],
            ["Created", bucket?.created ? formatWhen(bucket.created) : "Unavailable"],
            ["Access", bucket?.access || (denied ? "Reconnect required" : "Unavailable")],
            ["Public URL", bucket?.publicHost || "Private"],
          ]}
        />
        <Text variant="secondary" size="xs">
          Upload, delete, and new folder stay off until a write scope is added. Storage class here is the bucket default, not every object.
        </Text>
        <button
          type="button"
          className="inline-flex w-fit items-center gap-2 rounded-md border border-kumo-line bg-kumo-base px-2.5 py-1.5 font-mono text-xs text-kumo-default"
          onClick={() => void navigator.clipboard.writeText(command)}
        >
          $ {command}
        </button>
      </div>
    </Panel>
  );
}

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <div className="flex flex-col">
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 border-b border-kumo-hairline py-2 last:border-0">
          <Text variant="secondary" size="sm">{label}</Text>
          <span className="truncate text-right text-[13px] text-kumo-default">{value}</span>
        </div>
      ))}
    </div>
  );
}

function ObjectIcon({ object }: { object: R2ObjectRow }) {
  const kind = previewKind(object);
  if (kind === "image") return <ImageIcon size={14} className="shrink-0" />;
  if (kind === "video") return <FilmStripIcon size={14} className="shrink-0" />;
  if (kind === "audio") return <SpeakerHighIcon size={14} className="shrink-0" />;
  return <FileIcon size={14} className="shrink-0" />;
}

function previewKind(object: R2ObjectRow): "image" | "audio" | "video" | "text" | "file" {
  const type = (object.contentType || "").toLowerCase();
  const name = object.key.toLowerCase();
  if (type.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif|svg)$/.test(name)) return "image";
  if (type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|flac)$/.test(name)) return "audio";
  if (type.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) return "video";
  if (isText(object)) return "text";
  return "file";
}

function isText(object: R2ObjectRow): boolean {
  const type = (object.contentType || "").toLowerCase();
  if (type.startsWith("text/") || type.includes("json") || type.includes("xml") || type.includes("javascript") || type.includes("yaml")) return true;
  return /\.(json|txt|md|csv|svg|xml|html|css|js|ts|yml|yaml|log)$/.test(object.key.toLowerCase());
}

function typeLabel(object: R2ObjectRow): string {
  const type = object.contentType;
  if (type === "image/jpeg") return "JPEG image";
  if (type === "image/png") return "PNG image";
  if (type === "image/webp") return "WebP image";
  if (type === "image/gif") return "GIF image";
  if (type === "image/svg+xml") return "SVG image";
  if (type === "video/mp4") return "MP4 video";
  if (type === "audio/mpeg") return "MP3 audio";
  if (type === "application/pdf") return "PDF";
  if (type === "application/json") return "JSON";
  if (type) return type;
  const ext = object.key.split(".").pop();
  return ext && ext !== object.key ? ext.toUpperCase() : "File";
}

function displayName(key: string, prefix: string): string {
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

function parentPrefix(prefix: string): string | null {
  if (!prefix) return null;
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? "" : trimmed.slice(0, slash + 1);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function headerLine(bucket: StorageBucket | null, scripts: string[], loading: boolean, denied: boolean, unbound = false): string {
  if (unbound) return "Not bound to the primary Worker.";
  if (denied) return "Reconnect Cloudflare to read this bucket.";
  if (loading && !bucket) return "Loading bucket.";
  const parts = [
    bucket?.location?.toUpperCase(),
    bucket?.storageClass,
    bucket?.objectCount !== null && bucket?.objectCount !== undefined ? `${bucket.objectCount.toLocaleString()} objects` : null,
    bucket?.payloadSize !== null && bucket?.payloadSize !== undefined ? formatBytes(bucket.payloadSize) : null,
    scripts.length > 0 ? `Bound to ${scripts.join(", ")}` : "No bindings",
  ].filter(Boolean);
  return parts.join(" · ");
}

function count(value: number | null | undefined): string {
  return value === null || value === undefined ? "Unavailable" : value.toLocaleString();
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function formatWhen(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function safeBucket(name: string): boolean {
  return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name);
}

function notice(code: string): string {
  if (!code) return "";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "r2_unauthorized") return "Cloudflare refused R2. Reconnect so the grant includes R2 read.";
  if (code === "not_found") return "This bucket is not bound to the primary Worker.";
  return code;
}

export function UnavailableCell() {
  return <Text variant="secondary" size="sm">Unavailable</Text>;
}

export function LoadingCells() {
  return (
    <>
      <Table.Cell><Skeleton className="h-4 w-16" /></Table.Cell>
      <Table.Cell><Skeleton className="h-4 w-12" /></Table.Cell>
      <Table.Cell><Skeleton className="h-4 w-14" /></Table.Cell>
      <Table.Cell><Skeleton className="h-4 w-16" /></Table.Cell>
    </>
  );
}

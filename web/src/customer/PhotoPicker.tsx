import { useEffect, useId, useRef, useState } from "react";
import { Camera, CheckCircle2, IdCard, RefreshCw, Trash2 } from "lucide-react";
import type { PhotoKind } from "@shared/api/types";

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const PHOTO_MAX = 5 * 1024 * 1024;

export function validatePhoto(f: File): string | null {
  if (!PHOTO_TYPES.includes(f.type)) return "Pick a JPEG, PNG, WebP or GIF photo.";
  if (f.size > PHOTO_MAX) return "That photo is over 5 MB. Pick a smaller one.";
  return null;
}

interface Props {
  kind: PhotoKind;
  title: string;
  hint: string;
  file: File | null;
  onChange: (f: File | null) => void;
  /** 0..1 while uploading; 1 when done. */
  progress?: number | null;
  done?: boolean;
}

export function PhotoPicker({ kind, title, hint, file, onChange, progress, done }: Props) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!file) { setUrl(null); return; }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const Icon = kind === "damage" ? Camera : IdCard;
  const uploading = progress != null && progress < 1;

  return (
    <div className={`photo ${file ? "has-file" : ""}`} data-kind={kind}>
      <input
        id={inputId} ref={input} type="file" hidden
        accept={PHOTO_TYPES.join(",")}
        capture={kind === "damage" ? "environment" : undefined}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          const problem = validatePhoto(f);
          setError(problem);
          if (!problem) onChange(f);
        }}
      />
      {url ? (
        <img className="photo-thumb pop" src={url} alt={`${title} preview`} width={72} height={72} />
      ) : (
        <span className="photo-icon"><Icon size={26} aria-hidden /></span>
      )}
      <div className="photo-text">
        <strong>{title}</strong>
        <span className="muted">{file ? file.name : hint}</span>
        {uploading && (
          <span className="progress" role="progressbar" aria-label={`Uploading ${title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((progress ?? 0) * 100)}>
            <span style={{ transform: `scaleX(${progress ?? 0})` }} />
          </span>
        )}
        {done && <span className="photo-done"><CheckCircle2 size={16} aria-hidden /> Attached</span>}
        {error && <span className="error" role="alert">{error}</span>}
      </div>
      {!done && (
        <div className="photo-actions">
          <button type="button" className="btn btn-sm" onClick={() => input.current?.click()} disabled={uploading}>
            {file ? <><RefreshCw size={16} aria-hidden /> Change</> : <><Icon size={16} aria-hidden /> Add</>}
          </button>
          {file && !uploading && (
            <button type="button" className="btn btn-sm btn-ghost" aria-label={`Remove ${title}`} onClick={() => onChange(null)}>
              <Trash2 size={16} aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

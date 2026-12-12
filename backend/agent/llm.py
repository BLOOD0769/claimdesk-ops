"""L3 agent LLM provider — one place that knows about models and keys.

Design rules for the whole agent layer (see DECISION_LOG 16:10 entry):

- The LLM never touches the database and never decides alone. Server
  code gathers facts (tools), the LLM drafts, server code validates
  and clamps the draft against the real rules before anything applies.
- No SDK dependency: a plain HTTPS call to Gemini's generateContent.
  Zero new pip installs, so the README's 3-command promise holds.
- No key configured is a NORMAL state: `available()` is False and the
  endpoints answer 503 with a clear message. The L2 product keeps
  working end to end without any key.
"""
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent

# First working free-tier model wins; override with GEMINI_MODEL.
MODEL_CANDIDATES = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"]

_working_model = None


def _load_env_file():
    """Tiny .env reader (KEY=VALUE lines) — no python-dotenv dependency.
    Real environment variables win over the file."""
    env_path = ROOT / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def api_key():
    _load_env_file()
    return (os.environ.get("GEMINI_API_KEY") or "").strip()


def available():
    """True when an LLM can actually be called right now."""
    return bool(api_key())


def model_name():
    return _working_model or (os.environ.get("GEMINI_MODEL") or "").strip() or MODEL_CANDIDATES[0]


class AgentError(Exception):
    """Raised when the LLM call fails or returns unusable output.
    Endpoints translate this into a clean 502/503 — never a stack trace."""


def _call_gemini(model, prompt, system, temperature):
    url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
           f"{model}:generateContent?key={api_key()}")
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": temperature, "maxOutputTokens": 2048},
    }
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    req = urllib.request.Request(
        url, method="POST",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = json.loads(e.read()).get("error", {}).get("message", "")[:200]
        except Exception:
            pass
        raise AgentError(f"Gemini API error {e.code}: {detail}") from None
    except (urllib.error.URLError, TimeoutError) as e:
        raise AgentError(f"Gemini API unreachable: {e}") from None
    try:
        return data["candidates"][0]["content"]["parts"][0]["text"]
    except (KeyError, IndexError) as e:
        raise AgentError(f"Gemini returned no text: {json.dumps(data)[:200]}") from e


def generate(prompt, system=None, temperature=0.3):
    """One text completion. Picks the first free-tier model that answers;
    caches the choice for the life of the process."""
    global _working_model
    if not available():
        raise AgentError("no LLM key configured")
    key = api_key()
    candidates = ([os.environ["GEMINI_MODEL"].strip()]
                  if os.environ.get("GEMINI_MODEL", "").strip() else MODEL_CANDIDATES)
    last_err = None
    for model in ([_working_model] if _working_model else []) + \
                 [m for m in candidates if m != _working_model]:
        try:
            text = _call_gemini(model, prompt, system, temperature)
            _working_model = model
            return text
        except AgentError as e:
            # A bad model id (404) is worth retrying on the next candidate;
            # a bad key (401/403) is not.
            last_err = e
            if "400" in str(e) and "API key not valid" in str(e):
                raise
    raise last_err or AgentError("no Gemini model responded")


def generate_json(prompt, system=None, temperature=0.2):
    """A JSON object completion: strips code fences, parses, and raises
    AgentError on junk so callers can fail cleanly."""
    text = generate(
        prompt + "\n\nRespond with ONLY a valid JSON object. No markdown, "
        "no code fences, no commentary before or after.",
        system=system, temperature=temperature)
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`")
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:]
        cleaned = cleaned.strip()
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start == -1 or end <= start:
        raise AgentError(f"LLM returned non-JSON: {text[:200]}")
    try:
        return json.loads(cleaned[start:end + 1])
    except json.JSONDecodeError as e:
        raise AgentError(f"LLM JSON unparseable: {e}: {cleaned[:200]}") from e

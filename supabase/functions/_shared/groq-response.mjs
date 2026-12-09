const GROQ_COMPLETIONS_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_TIMEOUT_MS = 90_000;

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

export function getGroqErrorCode(responseBody) {
  let parsed;
  try {
    parsed = typeof responseBody === "string"
      ? JSON.parse(responseBody)
      : responseBody;
  } catch {
    return null;
  }

  const error = safeObject(safeObject(parsed).error);
  const rawCode = error.code || error.type;
  if (typeof rawCode !== "string") return null;

  const code = rawCode.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 80);
  return code || null;
}

export function getGroqErrorMessage(responseBody) {
  let parsed;
  try {
    parsed = typeof responseBody === "string"
      ? JSON.parse(responseBody)
      : responseBody;
  } catch {
    return "provider returned an unreadable error";
  }

  const rawMessage = safeObject(safeObject(parsed).error).message;
  if (typeof rawMessage !== "string" || !rawMessage.trim()) {
    return "provider returned no error message";
  }

  const message = rawMessage.toLowerCase();
  if (/api key|authentication|unauthorized|invalid token/.test(message)) {
    return "provider authentication rejected";
  }
  if (/rate.?limit|too many requests|quota/.test(message)) {
    return "provider rate limit or quota reached";
  }
  if (/model.{0,80}(not found|does not exist|unavailable|unsupported)/.test(message)) {
    return "configured model unavailable";
  }
  if (/context length|token limit|maximum.{0,20}tokens/.test(message)) {
    return "request exceeds model limits";
  }
  if (/invalid request|unsupported parameter|invalid parameter/.test(message)) {
    return "provider rejected request parameters";
  }
  if (/overloaded|temporarily unavailable|service unavailable|internal server error/.test(message)) {
    return "provider service unavailable";
  }

  return "provider returned an unclassified error";
}

export function groqFailureMessage(status, responseBody) {
  const code = getGroqErrorCode(responseBody);
  return `The AI analysis provider rejected the request (HTTP ${status}${code ? `; error code: ${code}` : ""}).`;
}

export function getGroqContent(responseBody) {
  const content = safeObject(responseBody).choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("The AI provider response did not contain message content.");
  }
  return content;
}

export function parseAIResponse(content) {
  const cleaned = content
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const parseObject = value => {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("The AI response must be a JSON object.");
    }
    return parsed;
  };

  try {
    return parseObject(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start >= 0 && end > start) {
      try {
        return parseObject(cleaned.slice(start, end + 1));
      } catch {
        throw new Error("The AI returned invalid JSON.");
      }
    }

    throw new Error("The AI returned an unreadable response.");
  }
}

export async function requestGroqAnalysis({
  apiKey,
  body,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let readingBody = false;

  try {
    const response = await fetchImpl(GROQ_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body,
      signal: controller.signal,
    });

    readingBody = true;
    const bodyText = await response.text();
    const trimmedBody = bodyText.trim();
    if (!trimmedBody) {
      return {
        ok: response.ok,
        status: response.status,
        bodyText,
        bodyData: null,
        bodyState: "empty",
      };
    }

    try {
      return {
        ok: response.ok,
        status: response.status,
        bodyText,
        bodyData: JSON.parse(bodyText),
        bodyState: "parsed",
      };
    } catch {
      return {
        ok: response.ok,
        status: response.status,
        bodyText,
        bodyData: null,
        bodyState: "invalid_json",
      };
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("The AI provider request timed out.");
    }
    if (readingBody) {
      throw new Error("The AI provider response body could not be read.");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

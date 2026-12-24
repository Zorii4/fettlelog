/** Translate only known server error codes; never render the server's raw message. */
export function problemKey(error: unknown, login = false): string {
  if (typeof error !== "object" || error === null) return "error";
  const data =
    "data" in error && typeof error.data === "object" && error.data !== null
      ? error.data
      : undefined;
  const code =
    data && "code" in data && typeof data.code === "string"
      ? data.code
      : undefined;
  switch (code) {
    case "HTTP_401":
      return login ? "invalid" : "sessionExpired";
    case "HTTP_403":
      return "forbidden";
    case "HTTP_429":
      return "rateLimit";
    case "HTTP_400":
      return "badRequest";
    default:
      return "error";
  }
}

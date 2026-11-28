export const runtime = "nodejs";

export { GET, POST } from "./handler";

// Next.js otherwise runs GET for HEAD, which would trigger ingestion.
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET, POST, OPTIONS" } });
}

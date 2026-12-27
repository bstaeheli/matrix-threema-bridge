/** The part of the bot SDK client used here; it adds the AppService token to the request. */
export interface MatrixMediaRequester {
  doRequest(
    method: "GET",
    endpoint: string,
    query: { readonly width: number; readonly height: number; readonly method: string },
    body: null,
    timeoutMs: number,
    raw: true,
    contentType: undefined,
    noEncoding: true
  ): Promise<{ readonly body: Buffer }>;
}

/** Maximum thumbnail edge recommended by the Threema protocol (csp.struct.yml, "Thumbnails"). */
const THREEMA_THUMBNAIL_EDGE = 512;

/** Fetch a scaled-down preview of Matrix media from the homeserver's authenticated media API. */
export async function downloadMatrixThumbnail(
  client: MatrixMediaRequester,
  mxcUrl: string,
  timeoutMs: number
): Promise<Buffer> {
  const match = /^mxc:\/\/([^/]+)\/([^/]+)$/.exec(mxcUrl);
  if (match === null) {
    throw new Error("Invalid mxc URL");
  }
  const [, serverName = "", mediaId = ""] = match;
  try {
    const response = await client.doRequest(
      "GET",
      `/_matrix/client/v1/media/thumbnail/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`,
      { width: THREEMA_THUMBNAIL_EDGE, height: THREEMA_THUMBNAIL_EDGE, method: "scale" },
      null,
      timeoutMs,
      true,
      undefined,
      true
    );
    return response.body;
  } catch (error) {
    // The SDK rejects with the raw response object when the error body is not Matrix JSON.
    if (error instanceof Error) throw error;
    throw new Error(`HTTP ${(error as { statusCode?: number }).statusCode ?? "error"}`, { cause: error });
  }
}

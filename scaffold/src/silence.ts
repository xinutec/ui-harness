/**
 * Whether a failed request's status means nothing answered: 0, the connection
 * gave nothing back; 504, a service worker's offline answer or a proxy whose
 * server did not reply. Any other status is the server speaking.
 */
export function silence(status: number): boolean {
  return status === 0 || status === 504;
}

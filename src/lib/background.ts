import { saveUpload } from './storage';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Download a remote image and store it locally (content-hashed, so repeat
// downloads dedupe). Returns the stored filename, or null on any failure.
export async function downloadAndStoreImage(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 20000);
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' },
      signal: c.signal,
    });
    clearTimeout(t);
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 2000 || buf.length > 20 * 1024 * 1024) return null;
    return saveUpload(buf, 'bg.jpg').path;
  } catch {
    return null;
  }
}

// Turn any background reference into a durable LOCAL upload path. A remote URL
// (e.g. a Pinterest pin) is downloaded and stored NOW, so generation never
// depends on the remote host being reachable later (that flakiness was silently
// dropping backgrounds and falling back to the original photo's background).
// Already-local paths pass through; on failure the original is returned so a
// later attempt can still resolve it.
export async function localizeBackgroundImage(input: string): Promise<string> {
  if (!input) return '';
  if (input.startsWith('/api/files/uploads/') || input.startsWith('/api/files/outputs/')) return input;
  if (!/^https?:\/\//i.test(input)) return input;
  const name = await downloadAndStoreImage(input);
  return name ? `/api/files/uploads/${name}` : input;
}

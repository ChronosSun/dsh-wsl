// Read-only raster images from WSL. The URL stays on DSH's origin: the Host's
// required cookie policy authenticates each load, unlike file:// or img-cookieless.
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { registry } from './registry.mjs'

export const IMAGE_ROUTE = '/dsh-wsl/file'
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
// No SVG: direct navigation to an active-content image must not become a script sink.
const MIMES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp']])

function validName(value, slashRequired = false) {
  return typeof value === 'string' && value.length <= 8192 && (!slashRequired || value.startsWith('/'))
    && !/[\u0000-\u001f\u007f\\:]/.test(value) && !value.split('/').some(part => part === '..' || part === '.')
    && (!slashRequired || parseInt(value.split(':')[0], 16) !== 0x7f2e)
}
function mime(path) { return validName(path, true) ? MIMES.get(posix.extname(path).toLowerCase()) : undefined }

/** Parse direct UNC WSL links. Other network paths and extended/device syntax are refused. */
export function wslFileFromPath(value) {
  if (typeof value !== 'string' || value.length > 8192) return undefined
  const match = /^(\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]/i.exec(value)
  if (!match) return undefined
  const separator = match[1][0]
  const body = value.slice(match[0].length)
  const parts = body.split(separator)
  if (parts.length < 2 || !validName(parts[0]) || !parts[0] || parts[0].includes('/')) return undefined
  // Unlike Win32 PathCch handling, do not reinterpret mixed separators as another server.
  if (value.includes(separator === '/' ? '\\' : '/')) return undefined
  const path = '/' + parts.slice(1).join('/')
  return mime(path) ? { distro: parts[0], path } : undefined
}

/** Resolve a preview without losing the DSH base path or emitting a navigation/file URL. */
export function imagePreviewUrl(value, baseURL) {
  const file = wslFileFromPath(value)
  if (!file) return undefined
  try {
    const url = new URL(IMAGE_ROUTE, baseURL)
    if (url.origin === 'null' || !['http:', 'https:'].includes(url.protocol)) return undefined
    url.search = ''; url.hash = ''
    url.searchParams.set('distro', file.distro)
    url.searchParams.set('path', file.path)
    return url.href
  } catch { return undefined }
}

/** Follow symlinks in the Linux filesystem; fail closed on the bytes and type. */
export async function readWslPreview({ distro, path }, { brokerFor, readBytes = readFile, signal: signalIn } = {}) {
  if (!validName(distro) || !distro || distro.includes('/') || !validName(path, true)) throw new Error('Unsupported image')
  const broker = (brokerFor ?? (() => registry.get(distro)))(distro, path)
  const timeout = AbortSignal.timeout(10_000)
  const signal = signalIn && signalIn !== timeout ? AbortSignal.any([timeout, signalIn]) : timeout
  const release = broker.retain?.('image-preview', signal)
  const call = (method, params) => broker.call(method, params, signal)
  try {
    const real = await call('realpath', { path })
    const type = mime(real?.path)
    if (!type) throw new Error('Unsupported image')
    const info = await call('stat', { path: real.path })
    if (!info || info.type !== 'file' || !Number.isFinite(info.size) || info.size <= 0 || info.size > MAX_IMAGE_BYTES) throw new Error('Unsupported image')
    signal.throwIfAborted()
    const data = new Uint8Array(await readBytes(real.path, { signal }))
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) throw new Error('Unsupported image')
    return { data, type, size: data.byteLength }
  } finally { release?.() }
}

export const imageRoute = {
  kind: 'exact', path: IMAGE_ROUTE, auth: 'required',
  async handler(req, res) {
    const abort = new AbortController()
    const stop = () => abort.abort()
    res.once('close', stop)
    try {
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end(); return }
      // This is an image loader, not an HTML/SVG document or arbitrary file sink.
      if (req.headers?.['sec-fetch-dest'] && req.headers['sec-fetch-dest'] !== 'image'
        || req.headers?.accept && !String(req.headers.accept).split(',').some(s => /^\s*image\//i.test(s))) {
        res.writeHead(415, { 'Cache-Control': 'no-store' }); res.end(); return
      }
      const requestURL = req.url instanceof URL ? req.url : new URL(req.url, 'http://localhost')
      const image = await readWslPreview({ distro: requestURL.searchParams.get('distro'), path: requestURL.searchParams.get('path') })
      if (abort.signal.aborted) return
      res.writeHead(200, {
        'Content-Type': image.type, 'Content-Length': String(image.size),
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      })
      res.end(image.data)
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end('Image unavailable')
      }
    } finally { res.off('close', stop) }
  },
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imagePreviewUrl, wslFileFromPath, readWslPreview } from '../src/image-preview.mjs'

const unc = String.raw`\\wsl.localhost\Ubuntu-24.04\home\me\cat.png`

test('direct WSL UNC links map to a same-origin raster route', () => {
  assert.deepEqual(wslFileFromPath(unc), { distro: 'Ubuntu-24.04', path: '/home/me/cat.png' })
  assert.deepEqual(wslFileFromPath('//wsl$/Ubuntu-24.04/tmp/CAFE.JPEG'), { distro: 'Ubuntu-24.04', path: '/tmp/CAFE.JPEG' })
  assert.equal(imagePreviewUrl(unc, 'https://devbox.example/workspace/session?x=1#y'),
    'https://devbox.example/dsh-wsl/file?distro=Ubuntu-24.04&path=%2Fhome%2Fme%2Fcat.png')
})

test('rejects other shares and ambiguous/extended filesystem syntax', () => {
  for (const value of [
    String.raw`\\server\share\home\me\cat.png`,
    String.raw`\\wsl.localhost\Ubuntu-24.04\home\me\cat.svg`,
    String.raw`\\wsl.localhost\Ubuntu-24.04\home\me\cat.png:stream`,
    String.raw`\\?\UNC\wsl.localhost\Ubuntu-24.04\home\me\cat.png`,
    String.raw`\\.\GLOBALROOT\Device\HarddiskVolume1\cat.png`,
    String.raw`\\wsl.localhost\Ubuntu-24.04/home/me/cat.png`,
    String.raw`\\wsl.localhost\Ubuntu-24.04\home\..\cat.png`,
    String.raw`\\wsl.localhost\Ubuntu-24.04\cat.png` + String.fromCharCode(0),
    String.raw`\\wsl.localhost\Ubuntu-24.04/..\cat.png`,
    'https://wsl.localhost/Ubuntu/home/me/cat.png',
    'file:///home/me/cat.png',
    null,
  ]) assert.equal(wslFileFromPath(value), undefined, String(value))
  assert.equal(imagePreviewUrl(unc, 'javascript:alert(1)'), undefined)
})

test('rejects image types and file sizes after following Linux symlinks', async () => {
  let retained = 0
  const reads = []
  const cases = {
    '/alias.png': { real: '/secret/cat.svg', info: { type: 'file', size: 5 } },
    '/big.png': { real: '/home/me/cat.png', info: { type: 'file', size: 33 * 1024 * 1024 } },
    '/home/me/cat.png': { real: '/home/me/cat.png', info: { type: 'file', size: 5 } },
  }
  let active = cases['/alias.png']
  const broker = {
    retain: () => { retained++; return () => { retained-- } },
    async call(op, props, signal) {
      assert.ok(signal instanceof AbortSignal)
      if (op === 'realpath') return { path: active.real }
      assert.equal(op, 'stat')
      assert.equal(props.path, active.real)
      return active.info
    },
  }
  const readBytes = async (path, options) => {
    assert.equal(path, active.real)
    assert.equal(options.signal.aborted, false)
    reads.push(path)
    return Buffer.alloc(5)
  }
  for (const path of ['/alias.png', '/big.png']) {
    active = cases[path]
    await assert.rejects(readWslPreview({ distro: 'Ubuntu', path }, { brokerFor: () => broker, readBytes }), /Unsupported image/)
    assert.equal(reads.length, 0)
    assert.equal(retained, 0)
  }
  active = cases['/home/me/cat.png']
  const result = await readWslPreview({ distro: 'Ubuntu', path: '/home/me/cat.png' }, { brokerFor: () => broker, readBytes })
  assert.equal(result.size, 5)
  assert.equal(result.type, 'image/png')
  assert.equal(reads.length, 1)
  assert.equal(retained, 0)
})

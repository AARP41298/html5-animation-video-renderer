// Compares Chrome and Obscura (https://github.com/h4ckf0r0day/obscura) on one page,
// with the same load / seek / capture steps as createRendererFactory() in render.js.
// node tools/obscura/probe.js <repo> <obscura.exe> <chrome|obscura> <outDir> <url or repo-relative path> <alpha 0|1> <frames to time> <frames to save, comma separated>
// Paths that are not URLs are served from <repo>. Prints timings and saves f<frame>.png into <outDir>.
const path = require('path')
const fs = require('fs')
const http = require('http')
const net = require('net')
const { spawn } = require('child_process')
const [repoArg, exe, engine, outDir, target, alphaArg, countArg, saveArg] = process.argv.slice(2)
const repo = path.resolve(repoArg)
const puppeteer = require(path.join(repo, 'node_modules/puppeteer'))
const alpha = alphaArg === '1'
const save = (saveArg || '').split(',').filter(Boolean).map(Number)

const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.jpg': 'image/jpeg', '.png': 'image/png' }
function serve() {
  const server = http.createServer((req, res) => {
    const file = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname))
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }).end(data)
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)))
}
const freePort = () => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) })
})
const step = (label, p, ms = 45000) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT at ${label}`)), ms)),
]).catch((e) => { throw new Error(`[${label}] ${e.message}`) })

;(async () => {
  fs.mkdirSync(outDir, { recursive: true })
  const server = await serve()
  const url = /^https?:/.test(target) ? target : `http://127.0.0.1:${server.address().port}/${target}`
  const t0 = Date.now()
  let browser, child
  try {
    if (engine === 'obscura') {
      const port = await freePort()
      child = spawn(exe, ['serve', '--port', String(port), '--allow-private-network'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const log = fs.createWriteStream(path.join(outDir, 'obscura.log'))
      child.stdout.pipe(log); child.stderr.pipe(log)
      for (let i = 0; ; i++) {
        try { browser = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}/devtools/browser`, defaultViewport: null }); break }
        catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)) }
      }
    } else browser = await puppeteer.launch({})
    const launchMs = Date.now() - t0
    const page = await step('newPage', browser.newPage())
    page.on('console', (m) => console.log('  PAGE LOG:', m.text().slice(0, 300)))
    page.on('pageerror', (m) => console.log('  PAGE ERROR:', String(m).slice(0, 300)))
    await step('goto', page.goto(url, { waitUntil: 'load' }))
    const dim = await step('dimensions', page.evaluate(async () => { for (let i = 0; i < 100; i++) { const s = document.querySelector('#scene'); if (s && s.offsetWidth && s.offsetHeight) return { width: s.offsetWidth, height: s.offsetHeight }; await new Promise((r) => setTimeout(r, 100)) } throw new Error('no #scene; body: ' + document.body.innerHTML.slice(0, 300)) }))
    console.log('  scene', JSON.stringify(dim))
    await step('setViewport', page.setViewport({ ...dim, deviceScaleFactor: 1 }))
    const info = await step('getInfo', page.evaluate(async () => {
      for (let i = 0; i < 50 && typeof getInfo !== 'function'; i++) await new Promise((r) => setTimeout(r, 100))
      return getInfo()
    }))
    console.log('  info', JSON.stringify(info).slice(0, 200))
    const cdp = await step('cdpSession', page.createCDPSession())
    if (alpha) await step('alpha', cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }))
    const readyMs = Date.now() - t0
    const total = info.numberOfFrames
    const count = Math.min(+countArg, total)
    const frames = save.concat(Array.from({ length: count }, (_, i) => Math.floor((i * total) / count)))
    let seek = 0, shot = 0, bytes = 0
    for (let k = 0; k < frames.length; k++) {
      const i = frames[k]
      const a = performance.now()
      const result = await step(`seek ${i}`, page.evaluate((f) => seekToFrame(f), i))
      const b = performance.now()
      const own = typeof result === 'string' && result.startsWith('data:image/png;base64,')
      const buf = Buffer.from(own ? result.slice(22) : (await step(`capture ${i}`, cdp.send('Page.captureScreenshot', {
        format: 'png', optimizeForSpeed: true, captureBeyondViewport: false,
        clip: { x: 0, y: 0, width: dim.width, height: dim.height, scale: 1 },
      }))).data, 'base64')
      const c = performance.now()
      if (k < save.length) fs.writeFileSync(path.join(outDir, `f${i}.png`), buf)
      else { seek += b - a; shot += c - b; bytes += buf.length }
    }
    const n = frames.length - save.length
    console.log(`OK ${engine} ${target} launch=${launchMs}ms ready=${readyMs}ms seek=${(seek / n).toFixed(1)}ms capture=${(shot / n).toFixed(1)}ms png=${(bytes / n / 1024).toFixed(0)}KB n=${n}`)
  } catch (e) {
    console.log(`FAIL ${engine} ${target}: ${e.message}`)
    process.exitCode = 1
  } finally {
    if (child) { try { browser && browser.disconnect() } catch (_) {} child.kill() }
    else if (browser) await browser.close().catch(() => {})
    server.close()
    setTimeout(() => process.exit(), 300)
  }
})()

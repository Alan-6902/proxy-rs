const { execFileSync } = require('node:child_process')
const path = require('node:path')

// 本机自签名的代码签名证书（登录钥匙串）。
// ad-hoc 签名的指定要求是 cdhash，每次构建都变，钥匙串就把新包当成陌生应用、反复要求授权；
// 用固定证书签名后，指定要求变成「标识 + 证书」，授权一次即可沿用到之后的每次部署。
const SIGNING_IDENTITY = 'Proxy RS Local Signing'
const ADHOC_IDENTITY = '-'
// extraResources 里的可执行文件：qoder-rs、aihub-rs 会读写钥匙串，需要固定标识
const EMBEDDED_BINARIES = ['kiro-rs', 'qoder-rs', 'aihub-rs']
const BUNDLE_ID = 'com.proxy.rs'

function hasIdentity(name) {
  try {
    const output = execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning'], {
      encoding: 'utf8'
    })
    return output.includes(`"${name}"`)
  } catch {
    return false
  }
}

function sign(target, identity, extra = []) {
  execFileSync('/usr/bin/codesign', ['--force', '--sign', identity, ...extra, target], {
    stdio: 'inherit'
  })
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const identity = hasIdentity(SIGNING_IDENTITY) ? SIGNING_IDENTITY : ADHOC_IDENTITY
  if (identity === ADHOC_IDENTITY)
    console.warn(`未找到代码签名证书「${SIGNING_IDENTITY}」，改用 ad-hoc 签名（部署后钥匙串会再次要求授权）`)

  // 先签内嵌二进制，再签整个 App：App 的资源封印要包含二进制签名后的内容
  for (const name of EMBEDDED_BINARIES)
    sign(path.join(appPath, 'Contents', 'Resources', name), identity, [
      '--identifier',
      `${BUNDLE_ID}.${name}`
    ])
  sign(appPath, identity, ['--deep'])
}

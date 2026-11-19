import fs from 'fs'
import path from 'path'
import os from 'os'

export interface DetectedBrowser {
  name: string
  executablePath: string
  exists: boolean
}

/**
 * 探测本机常见 Chromium / Chrome / Edge 浏览器路径
 */
export function detectLocalBrowsers(): DetectedBrowser[] {
  const platform = os.platform()
  const candidates: Array<{ name: string; paths: string[] }> = []

  if (platform === 'darwin') {
    candidates.push(
      {
        name: 'Google Chrome',
        paths: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
        ]
      },
      {
        name: 'Microsoft Edge',
        paths: [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
        ]
      },
      {
        name: 'Chromium',
        paths: [
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          path.join(os.homedir(), 'Applications/Chromium.app/Contents/MacOS/Chromium')
        ]
      },
      {
        name: 'Brave Browser',
        paths: [
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          path.join(os.homedir(), 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
        ]
      }
    )
  } else if (platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData\\Local')

    candidates.push(
      {
        name: 'Google Chrome',
        paths: [
          path.join(programFiles, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(programFilesX86, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe')
        ]
      },
      {
        name: 'Microsoft Edge',
        paths: [
          path.join(programFiles, 'Microsoft\\Edge\\Application\\msedge.exe'),
          path.join(programFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe')
        ]
      }
    )
  } else {
    // Linux
    candidates.push(
      {
        name: 'Google Chrome',
        paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
      },
      {
        name: 'Chromium',
        paths: ['/usr/bin/chromium', '/usr/bin/chromium-browser']
      }
    )
  }

  const result: DetectedBrowser[] = []

  for (const item of candidates) {
    for (const p of item.paths) {
      if (fs.existsSync(p)) {
        result.push({
          name: item.name,
          executablePath: p,
          exists: true
        })
        break
      }
    }
  }

  return result
}

/** 获取首选可用的浏览器路径，如果找不到返回 null */
export function getPreferredBrowserExecutable(): string | null {
  const browsers = detectLocalBrowsers()
  if (browsers.length > 0 && browsers[0].exists) {
    return browsers[0].executablePath
  }
  return null
}

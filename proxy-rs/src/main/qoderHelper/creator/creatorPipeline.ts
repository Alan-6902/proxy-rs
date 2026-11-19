import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { v4 as uuidv4 } from 'uuid'
import { getPreferredBrowserExecutable, detectLocalBrowsers } from './browserFinder'
import {
  CHROMIUM_LAUNCH_ARGS,
  getRandomUserAgent,
  STEALTH_JS,
  QODER_REDIRECT_JS,
  resolveProxyGeo
} from './stealth'
import { solveSliderLocal } from './sliderSolver'
import { PatManager } from './patManager'
import { TempikClient } from './tempmail'
import { fetchLeadbeeMails } from '../leadbeeFetcher'
import { loadQoderHelperData, saveSingleAccount } from '../configStore'
import { syncAccountToQoderPool } from '../proxySync'
import type { KiroRsAdminTarget } from '../../accountDb/adminApi'
import type {
  QoderCreatorStartOptions,
  QoderCreatorTaskStatus,
  QoderCreatorProgressEvent,
  QoderImportedAccount
} from '../../../shared/qoderHelper'

function generateRandomPassword(length = 14): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*'
  let pwd = ''
  for (let i = 0; i < length; i++) {
    pwd += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  return pwd
}

export class QoderCreatorPipeline {
  private static instance: QoderCreatorPipeline | null = null

  private isRunning = false
  private shouldStop = false
  private activeBrowser: Browser | null = null
  private getQoderTarget: (() => KiroRsAdminTarget | null) | null = null

  private status: QoderCreatorTaskStatus = {
    isRunning: false,
    totalTarget: 0,
    completedCount: 0,
    successCount: 0,
    failCount: 0,
    logs: [],
    createdPats: []
  }

  private onProgressCallback?: (event: QoderCreatorProgressEvent) => void

  private constructor() {}

  static getInstance(): QoderCreatorPipeline {
    if (!QoderCreatorPipeline.instance) {
      QoderCreatorPipeline.instance = new QoderCreatorPipeline()
    }
    return QoderCreatorPipeline.instance
  }

  setQoderTargetGetter(getter: () => KiroRsAdminTarget | null) {
    this.getQoderTarget = getter
  }

  getStatus(): QoderCreatorTaskStatus {
    return { ...this.status }
  }

  detectEnvironment() {
    const browsers = detectLocalBrowsers()
    const preferred = getPreferredBrowserExecutable()
    return {
      browsers,
      preferredBrowser: preferred,
      hasBrowser: Boolean(preferred)
    }
  }

  private log(message: string) {
    const timeStr = new Date().toLocaleTimeString()
    const line = `[${timeStr}] ${message}`
    this.status.logs.push(line)
    if (this.status.logs.length > 300) {
      this.status.logs.shift()
    }
    this.notifyProgress(line)
  }

  private notifyProgress(latestLog?: string) {
    if (this.onProgressCallback) {
      this.onProgressCallback({
        status: this.getStatus(),
        logItem: latestLog
      })
    }
  }

  stop() {
    if (!this.isRunning) return
    this.log('🛑 收到停止指令，正在安全关闭当前任务...')
    this.shouldStop = true
    this.status.isRunning = false
    if (this.activeBrowser) {
      this.activeBrowser.close().catch(() => {})
      this.activeBrowser = null
    }
    this.notifyProgress()
  }

  async start(
    options: QoderCreatorStartOptions,
    onProgress?: (event: QoderCreatorProgressEvent) => void
  ): Promise<{ success: boolean; error?: string }> {
    if (this.isRunning) {
      return { success: false, error: '批量造号流水线正在运行中' }
    }

    const browserExe = options.browserExecutablePath || getPreferredBrowserExecutable()
    if (!browserExe) {
      return {
        success: false,
        error: '未在系统中检测到可用的 Chrome / Edge 浏览器，请先安装 Chrome 或手动指定路径'
      }
    }

    this.onProgressCallback = onProgress
    this.isRunning = true
    this.shouldStop = false

    this.status = {
      isRunning: true,
      totalTarget: options.targetCount,
      completedCount: 0,
      successCount: 0,
      failCount: 0,
      logs: [],
      createdPats: []
    }

    this.log(`🚀 启动自动化批量造号引擎 | 目标: ${options.targetCount} 个 | 浏览器: ${browserExe}`)
    this.notifyProgress()

    // 准备待处理的账号队列
    const accountQueue: Array<{
      email: string
      password?: string
      clientId?: string
      refreshToken?: string
    }> = []

    if (options.emailSource === 'custom' && options.customAccounts) {
      accountQueue.push(...options.customAccounts)
    } else if (options.emailSource === 'leadbee') {
      const data = loadQoderHelperData()
      const existing = data.accounts.filter(
        (a) => a.status === 'pending' && a.email && a.clientId && a.refreshToken
      )
      accountQueue.push(...existing)
      this.log(`从现有邮箱库载入 ${accountQueue.length} 个待注册邮箱`)
    }

    // 后台异步执行流水线主循环
    this.runPipelineLoop(options, browserExe, accountQueue).catch((err) => {
      this.log(`流水线运行异常中断: ${err?.message || err}`)
      this.isRunning = false
      this.status.isRunning = false
      this.status.error = err?.message || String(err)
      this.notifyProgress()
    })

    return { success: true }
  }

  private async runPipelineLoop(
    options: QoderCreatorStartOptions,
    browserExe: string,
    accountQueue: Array<{
      email: string
      password?: string
      clientId?: string
      refreshToken?: string
    }>
  ) {
    try {
      while (
        !this.shouldStop &&
        this.status.successCount < options.targetCount &&
        this.status.completedCount < options.targetCount
      ) {
        // 取账号
        let targetAccount = accountQueue.shift()

        // 如果是临时邮箱模式且队列空，自动生成一个临时邮箱
        let tempmailClient: TempikClient | null = null
        if (!targetAccount && options.emailSource === 'tempmail') {
          try {
            tempmailClient = new TempikClient(options.tempmailBaseUrl)
            const tempEmail = await tempmailClient.createInbox()
            targetAccount = {
              email: tempEmail,
              password: generateRandomPassword()
            }
          } catch (e: any) {
            this.log(`创建临时邮箱失败: ${e?.message || e}`)
            this.status.failCount++
            this.status.completedCount++
            this.notifyProgress()
            await new Promise((r) => setTimeout(r, 3000))
            continue
          }
        }

        if (!targetAccount) {
          this.log(`⚠️ 无可用邮箱，流水线任务结束`)
          break
        }

        const currentIndex = this.status.completedCount + 1
        this.log(`------------------------------------------------`)
        this.log(`[#${currentIndex}/${options.targetCount}] 开始处理账号: ${targetAccount.email}`)
        this.status.currentEmail = targetAccount.email
        this.status.currentStep = '正在启动无痕环境'
        this.notifyProgress()

        const result = await this.processSingleAccount(
          targetAccount,
          options,
          browserExe,
          tempmailClient
        )

        this.status.completedCount++
        if (result.success && result.pat) {
          this.status.successCount++
          this.log(`🎉 账号 ${targetAccount.email} 注册并签发 PAT 成功！`)

          // 自动推入 Qoder 反代池
          let synced = false
          if (options.autoSyncToPool) {
            this.log(`正在自动同步至 Qoder 本地反代池 (12890)...`)
            try {
              const target = this.getQoderTarget ? this.getQoderTarget() : null
              const accToSync: QoderImportedAccount = {
                id: uuidv4(),
                email: targetAccount.email,
                password: targetAccount.password,
                pat: result.pat,
                status: 'pending',
                importedAt: Date.now(),
                updatedAt: Date.now()
              }
              const syncRes = await syncAccountToQoderPool(accToSync, target)
              if (syncRes.success) {
                synced = true
                this.log(`✅ 已无缝汇入反代池并激活积分调度！`)
              } else {
                this.log(`⚠️ 反代池同步警告: ${syncRes.error}`)
              }
            } catch (e: any) {
              this.log(`反代池同步失败: ${e?.message || e}`)
            }
          }

          this.status.createdPats.push({
            email: targetAccount.email,
            pat: result.pat,
            createdAt: Date.now(),
            syncedToPool: synced
          })
        } else {
          this.status.failCount++
          this.log(`❌ 账号 ${targetAccount.email} 流程失败: ${result.error || '未知错误'}`)
        }

        this.notifyProgress()

        if (this.shouldStop) break

        // 间隔等待，降低风控几率
        const delayMs = 3000 + Math.random() * 2000
        this.log(`等待 ${Math.round(delayMs / 1000)} 秒后进入下一个账号...`)
        await new Promise((r) => setTimeout(r, delayMs))
      }
    } finally {
      this.isRunning = false
      this.status.isRunning = false
      this.status.currentEmail = undefined
      this.status.currentStep = undefined
      this.log(
        `🏁 自动化批量造号任务已结束。成功: ${this.status.successCount}，失败: ${this.status.failCount}`
      )
      this.notifyProgress()
    }
  }

  private async processSingleAccount(
    account: {
      email: string
      password?: string
      clientId?: string
      refreshToken?: string
    },
    options: QoderCreatorStartOptions,
    browserExe: string,
    tempmailClient: TempikClient | null
  ): Promise<{ success: boolean; pat?: string; error?: string }> {
    let browser: Browser | null = null
    let context: BrowserContext | null = null

    try {
      // 解析代理
      let proxyConfig: any = undefined
      const proxyUrl = options.proxyUrl?.trim()
      if (proxyUrl) {
        try {
          const parsed = new URL(proxyUrl)
          proxyConfig = {
            server: `${parsed.protocol}//${parsed.host}`
          }
          if (parsed.username) proxyConfig.username = decodeURIComponent(parsed.username)
          if (parsed.password) proxyConfig.password = decodeURIComponent(parsed.password)
        } catch {
          this.log(`⚠️ 代理 URL 解析失败: ${proxyUrl}`)
        }
      }

      this.status.currentStep = '正在启动防检测浏览器'
      this.notifyProgress()

      browser = await chromium.launch({
        executablePath: browserExe,
        headless: options.headless,
        args: CHROMIUM_LAUNCH_ARGS,
        proxy: proxyConfig
      })
      this.activeBrowser = browser

      const geo = await resolveProxyGeo(options.proxyUrl)
      const userAgent = getRandomUserAgent()
      context = await browser.newContext({
        userAgent,
        viewport: {
          width: 1280 + Math.floor(Math.random() * 100),
          height: 800 + Math.floor(Math.random() * 100)
        },
        locale: geo.locale,
        timezoneId: geo.timezoneId
      })

      // 注入防检测 JS 与重定向拦截
      await context.addInitScript(STEALTH_JS)
      await context.addInitScript(QODER_REDIRECT_JS)

      const page = await context.newPage()

      // 访问注册页
      this.status.currentStep = '正在打开 Qoder 注册页面'
      this.notifyProgress()
      this.log(`访问注册入口: https://qoder.com/users/sign-up`)

      await page.goto('https://qoder.com/users/sign-up', {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      })
      await page.waitForTimeout(3500)

      // 填表 (Name + Email)
      this.status.currentStep = '正在填写注册表单'
      this.notifyProgress()
      await page.fill('#basic_firstName', 'Dev')
      await page.fill('#basic_lastName', 'User')
      await page.fill('#basic_email', account.email)

      // 勾选用户条款
      const cb = await page.$('input[type=checkbox]')
      if (cb) {
        await cb.check({ force: true }).catch(() => {})
      }

      // 点击 Continue
      await this.clickAny(page, [
        'button[type="submit"]:visible',
        'button:has-text("Continue")',
        'button:has-text("继续")',
        'button:has-text("继 续")'
      ])
      await page.waitForTimeout(3500)

      // 填写密码
      this.status.currentStep = '正在输入密码'
      this.notifyProgress()
      const password = account.password || generateRandomPassword()
      account.password = password

      const pwInput = await page.$('#basic_password')
      if (pwInput) {
        await pwInput.click({ force: true })
        await page.keyboard.type(password, { delay: 20 })
      }
      await this.clickAny(page, [
        'button[type="submit"]:visible',
        'button:has-text("Continue")',
        'button:has-text("继续")',
        'button:has-text("继 续")'
      ])
      await page.waitForTimeout(3500)

      // 阿里云的行为校验会拒绝一切自动化拖动，所以拼图展开后默认交给用户手动拖。
      // 只有显式关闭 manualCaptcha 时才回退到自动求解。
      this.status.currentStep = '正在等待人机校验'
      this.notifyProgress()

      const humanCheck = page.getByText(/we need to be sure you are human|请完成人机验证/)
      const captchaAppeared = await humanCheck
        .waitFor({ timeout: 20000 })
        .then(() => true)
        .catch(() => false)

      if (captchaAppeared) {
        const manual = options.manualCaptcha !== false
        if (manual) {
          const passed = await this.waitForManualCaptcha(page)
          if (!passed) {
            return { success: false, error: '等待手动拖动滑块超时' }
          }
        } else {
          const solved = await solveSliderLocal(page, 5, (msg) => this.log(msg))
          if (!solved) {
            return { success: false, error: '阿里云滑块验证未能通过' }
          }
        }
      }

      await page.waitForTimeout(2000)

      // 等待邮件验证码
      this.status.currentStep = '等待邮箱接收 6 位验证码'
      this.notifyProgress()
      this.log(`📬 正在从邮箱 ${account.email} 提取验证码...`)

      let otpCode: string | null = null

      if (account.clientId && account.refreshToken) {
        // 使用 Leadbee / Fyui 取件
        otpCode = await this.pollLeadbeeOtp(account.email, account.clientId, account.refreshToken)
      } else if (tempmailClient) {
        // 使用 Tempmail 取件
        otpCode = await tempmailClient.waitForOtp(account.email, 120, 4, (left) => {
          this.status.currentStep = `等待验证码中 (倒计时 ${left}s)`
          this.notifyProgress()
        })
      } else {
        // 其他情况轮询尝试通用提取
        otpCode = await this.pollLeadbeeOtp(account.email, '', '')
      }

      if (!otpCode) {
        return { success: false, error: '等待验证码超时或未提取到有效 6 位数字验证码' }
      }

      this.log(`✅ 成功捕获邮件验证码: ${otpCode}`)

      // 填入验证码
      this.status.currentStep = '正在填入验证码'
      this.notifyProgress()

      const otpInput = await page.$(
        'input[autocomplete="one-time-code"], input[maxlength="6"], input[aria-label="验证码"], input.ant-otp-input'
      )
      if (otpInput) {
        await otpInput.click()
        await page.waitForTimeout(200)
        await page.keyboard.type(otpCode, { delay: 60 })
      } else {
        const inputs = await page.$$('input:not([type="hidden"])')
        if (inputs.length > 0) {
          await inputs[0].click()
          await page.keyboard.type(otpCode, { delay: 60 })
        }
      }

      await page.waitForTimeout(500)
      await this.clickAny(page, [
        'button[type="submit"]:visible',
        'button:has-text("Create account")',
        'button:has-text("创建账号")',
        'button:has-text("Verify")',
        'button:has-text("验证")',
        'button:has-text("完成注册")'
      ])

      // 等待注册完成跳转
      this.status.currentStep = '正在完成注册并签发 PAT'
      this.notifyProgress()
      await page.waitForTimeout(6000)

      // 在已登录 session 中自动调用接口创建 1 年有效期的 PAT
      this.log(`🔑 正在通过官方会话签发 12 个月有效期 PAT (Personal Access Token)...`)
      const patRes = await PatManager.create(page, 'proxy-rs')

      if (!patRes.token) {
        return {
          success: false,
          error: `PAT 签发失败 (HTTP ${patRes.status}): ${patRes.error || patRes.body.slice(0, 100)}`
        }
      }

      this.log(`✨ 成功生成 PAT 凭据: ${patRes.token.slice(0, 12)}...${patRes.token.slice(-6)}`)

      // 入库记录
      const newAcc: QoderImportedAccount = {
        id: uuidv4(),
        email: account.email,
        password: account.password,
        clientId: account.clientId,
        refreshToken: account.refreshToken,
        pat: patRes.token,
        status: 'pending',
        importedAt: Date.now(),
        updatedAt: Date.now()
      }
      saveSingleAccount(newAcc)

      return {
        success: true,
        pat: patRes.token
      }
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) }
    } finally {
      if (context) await context.close().catch(() => {})
      if (browser) await browser.close().catch(() => {})
      this.activeBrowser = null
    }
  }

  private async pollLeadbeeOtp(
    email: string,
    clientId: string,
    refreshToken: string,
    maxWaitSec = 90
  ): Promise<string | null> {
    const startTime = Date.now()
    const deadline = startTime + maxWaitSec * 1000

    while (Date.now() < deadline) {
      const left = Math.round((deadline - Date.now()) / 1000)
      this.status.currentStep = `正在轮询邮箱取件 (剩余 ${left}s)`
      this.notifyProgress()

      try {
        const res = await fetchLeadbeeMails({ email, clientId, refreshToken })
        if (res.success && res.latestOtp) {
          return res.latestOtp
        }
      } catch {
        // 继续重试
      }

      await new Promise((r) => setTimeout(r, 4000))
    }

    return null
  }

  /**
   * 把浏览器留在前台，等用户手动拖完滑块。
   * 自动化轨迹过不了阿里云的行为校验，只有真实的手可以。
   */
  private async waitForManualCaptcha(page: Page, maxWaitSec = 180): Promise<boolean> {
    await page.bringToFront().catch(() => {})
    this.log('等待你手动拖动滑块，拖完后流水线会自动继续')

    const deadline = Date.now() + maxWaitSec * 1000
    while (Date.now() < deadline) {
      const left = Math.round((deadline - Date.now()) / 1000)
      this.status.currentStep = `请在浏览器里拖动滑块（剩余 ${left}s）`
      this.notifyProgress()

      const passed = await page
        .evaluate(() => {
          const text = document.body ? document.body.innerText : ''
          return !text.includes('请完成人机验证') && !text.includes('we need to be sure you are human')
        })
        .catch(() => false)
      if (passed) {
        this.log('人机验证已通过')
        return true
      }
      await page.waitForTimeout(1000)
    }
    return false
  }

  private async clickAny(page: Page, selectors: string[]): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const el = await page.$(sel)
        if (el) {
          await el.click({ timeout: 2500 })
          return true
        }
      } catch {
        // 尝试下一个选择器
      }
    }
    return false
  }
}

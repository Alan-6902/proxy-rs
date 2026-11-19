import type { Page } from 'playwright-core'

/**
 * 纯前端 Canvas 缺口定位算法脚本字符串 (evaluate 在浏览器环境运行)
 */
export const SOLVER_JS = `
async () => {
  const bgImg = document.querySelector('#aliyunCaptcha-img');
  const puzzleImg = document.querySelector('#aliyunCaptcha-puzzle');
  const slider = document.querySelector('#aliyunCaptcha-sliding-slider');
  if (!bgImg || !puzzleImg || !slider) return { targetX: -1, error: 'missing-elements' };

  async function getPixels(img) {
    const res = await fetch(img.src, { signal: AbortSignal.timeout(10000) });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const tmp = new Image();
    await new Promise((resolve, reject) => {
      tmp.onload = resolve;
      tmp.onerror = reject;
      tmp.src = url;
    });
    const c = document.createElement('canvas');
    c.width = tmp.naturalWidth;
    c.height = tmp.naturalHeight;
    const ctx = c.getContext('2d');
    if (!ctx) return { w: 0, h: 0, d: new Uint8ClampedArray(0) };
    ctx.drawImage(tmp, 0, 0);
    const id = ctx.getImageData(0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return { w: c.width, h: c.height, d: id.data };
  }

  const bg = await getPixels(bgImg);
  const pz = await getPixels(puzzleImg);
  if (!bg.w || !pz.w) return { targetX: -1, error: 'failed-load-images' };

  // 1) 查找拼图的不透明边界 (Alpha bounding box)
  let pzMinX = pz.w, pzMaxX = 0, pzMinY = pz.h, pzMaxY = 0;
  for (let y = 0; y < pz.h; y++) {
    for (let x = 0; x < pz.w; x++) {
      if (pz.d[(y * pz.w + x) * 4 + 3] > 128) {
        if (x < pzMinX) pzMinX = x;
        if (x > pzMaxX) pzMaxX = x;
        if (y < pzMinY) pzMinY = y;
        if (y > pzMaxY) pzMaxY = y;
      }
    }
  }

  const cw = pzMaxX - pzMinX + 1;
  const ch = pzMaxY - pzMinY + 1;
  if (cw <= 0 || ch <= 0) return { targetX: -1, error: 'empty-puzzle' };

  const pzG = new Float64Array(cw * ch);
  const pzM = new Uint8Array(cw * ch);
  let maskN = 0;
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      const si = ((pzMinY + cy) * pz.w + (pzMinX + cx)) * 4;
      const di = cy * cw + cx;
      const a = pz.d[si + 3];
      pzM[di] = a > 128 ? 1 : 0;
      if (a > 128) maskN++;
      pzG[di] = pz.d[si] * 0.299 + pz.d[si + 1] * 0.587 + pz.d[si + 2] * 0.114;
    }
  }

  const bgG = new Float64Array(bg.w * bg.h);
  for (let i = 0; i < bg.w * bg.h; i++) {
    bgG[i] = bg.d[i * 4] * 0.299 + bg.d[i * 4 + 1] * 0.587 + bg.d[i * 4 + 2] * 0.114;
  }

  function blur(data, w, h) {
    const o = new Float64Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        o[y * w + x] = (
          data[(y - 1) * w + (x - 1)] + 2 * data[(y - 1) * w + x] + data[(y - 1) * w + (x + 1)] +
          2 * data[y * w + (x - 1)] + 4 * data[y * w + x] + 2 * data[y * w + (x + 1)] +
          data[(y + 1) * w + (x - 1)] + 2 * data[(y + 1) * w + x] + data[(y + 1) * w + (x + 1)]
        ) / 16;
      }
    }
    return o;
  }

  const bgB = blur(bgG, bg.w, bg.h);
  const pzB = blur(pzG, cw, ch);

  function ncc(src, sw, sh, tpl, tw, th, mask, mCount, offY) {
    let bx = -1, by = -1, bs = -2;
    const y0 = Math.max(0, offY - 10);
    const y1 = Math.min(sh - th, offY + 10);

    for (let ox = 1; ox <= sw - tw - 1; ox++) {
      for (let oy = y0; oy <= y1; oy++) {
        let tm = 0, sm = 0;
        for (let i = 0; i < mCount; i++) {
          if (!mask[i]) continue;
          const tx = i % tw, ty = (i / tw) | 0;
          tm += tpl[i];
          sm += src[(oy + ty) * sw + (ox + tx)];
        }
        tm /= mCount;
        sm /= mCount;
        let tv = 0, sv = 0, cv = 0;
        for (let i = 0; i < mCount; i++) {
          if (!mask[i]) continue;
          const tx = i % tw, ty = (i / tw) | 0;
          const td = tpl[i] - tm;
          const sd = src[(oy + ty) * sw + (ox + tx)] - sm;
          tv += td * td;
          sv += sd * sd;
          cv += sd * td;
        }
        tv /= mCount;
        sv /= mCount;
        const ts = Math.sqrt(tv), ss = Math.sqrt(sv);
        if (ts < 0.001 || ss < 0.001) continue;
        const n = cv / (mCount * ss * ts);
        if (n > bs) {
          bs = n;
          bx = ox;
          by = oy;
        }
      }
    }
    return { bx, by, bs };
  }

  const nccR = ncc(bgB, bg.w, bg.h, pzB, cw, ch, pzM, maskN, pzMinY);
  let targetX = nccR.bx;

  // 兜底方案：使用水平 Sobel 梯度扫描缺口边缘
  if (targetX <= 15) {
    const sx = new Float64Array(bg.w * bg.h);
    for (let y = 1; y < bg.h - 1; y++) {
      for (let x = 1; x < bg.w - 1; x++) {
        sx[y * bg.w + x] =
          -bgB[(y - 1) * bg.w + (x - 1)] + bgB[(y - 1) * bg.w + (x + 1)] -
          2 * bgB[y * bg.w + (x - 1)] + 2 * bgB[y * bg.w + (x + 1)] -
          bgB[(y + 1) * bg.w + (x - 1)] + bgB[(y + 1) * bg.w + (x + 1)];
      }
    }
    const yS = Math.floor(bg.h * 0.1), yE = Math.floor(bg.h * 0.9);
    const col = new Float64Array(bg.w);
    for (let x = 1; x < bg.w - 1; x++) {
      let s = 0;
      for (let y = yS; y < yE; y++) s += Math.abs(sx[y * bg.w + x]);
      col[x] = s;
    }
    let bx = 30, bsm = 0;
    for (let x = 30; x < bg.w - 30; x++) {
      if (col[x] > bsm) {
        bsm = col[x];
        bx = x;
      }
    }
    targetX = bx;
  }

  const bgRect = bgImg.getBoundingClientRect();
  const sRect = slider.getBoundingClientRect();
  const scale = bgRect.width / bg.w;
  const pzOff = pzMinX || 0;
  const displayLeft = (targetX - pzOff) * scale;

  return {
    targetX,
    score: nccR.bs,
    method: targetX <= 15 ? 'gap-fallback' : 'gray-ncc',
    displayLeft: displayLeft < 10 ? 10 : displayLeft,
    sliderX: sRect.x,
    sliderY: sRect.y,
    sliderW: sRect.width,
    sliderH: sRect.height,
    bgDisplayW: bgRect.width,
    bgNaturalW: bg.w
  };
}
`

export interface SolverResult {
  targetX: number
  score?: number
  method?: string
  displayLeft: number
  sliderX: number
  sliderY: number
  sliderW: number
  sliderH: number
  bgDisplayW: number
  bgNaturalW: number
  error?: string
}

/**
 * 校验滑块是否已被解决
 */
export async function isCaptchaSolved(page: Page): Promise<boolean> {
  try {
    const body = await page.evaluate(() =>
      document.body ? document.body.innerText.toLowerCase().substring(0, 500) : ''
    )
    if (body.includes('verified') || body.includes('success')) {
      return true
    }

    // 检查包装层可见性（如果隐藏了，说明验证成功）
    const wrapperVisible = await page.evaluate(() => {
      const w = document.querySelector('#aliyunCaptcha-captcha-wrapper')
      return w ? (w as HTMLElement).offsetParent !== null : false
    })
    if (!wrapperVisible) return true

    // 检查滑块按钮（如果消失了，说明验证成功）
    const sliderVisible = await page.evaluate(() => {
      const s = document.querySelector('#aliyunCaptcha-sliding-slider')
      return s ? (s as HTMLElement).offsetParent !== null : false
    })
    if (!sliderVisible) return true

    // 检查成功标记 class
    const hasSuccessClass = await page.evaluate(() => {
      const s = document.querySelector('#aliyunCaptcha-sliding-slider')
      const c = document.querySelector('#aliyunCaptcha-captcha-body')
      const ci = document.querySelector(
        '#aliyunCaptcha-check-icon, [class*=success], [class*=pass]'
      )
      if (ci && (ci as HTMLElement).offsetParent !== null) return true
      if (s && (s.className.includes('success') || s.className.includes('pass'))) return true
      if (c && (c.className.includes('success') || c.className.includes('pass'))) return true
      return false
    })

    return Boolean(hasSuccessClass)
  } catch {
    return false
  }
}

/**
 * 本地纯算法识别并拖拽解决阿里云滑块验证码
 */
export async function solveSliderLocal(
  page: Page,
  maxAttempts = 5,
  onLog?: (msg: string) => void
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onLog?.(`滑块验证第 ${attempt}/${maxAttempts} 次尝试...`)

    try {
      // 展开拼图（若处于收起状态）
      try {
        await page.click('#aliyunCaptcha-captcha-left', { timeout: 2000 })
        await page.waitForTimeout(2000)
      } catch {
        // 忽略未收起状态
      }

      // 等待图片与滑块完全加载
      await page.waitForFunction(
        () => {
          const i = document.querySelector('#aliyunCaptcha-img') as HTMLImageElement | null
          const s = document.querySelector('#aliyunCaptcha-sliding-slider') as HTMLElement | null
          return (
            Boolean(i && i.complete && i.naturalWidth > 0) &&
            Boolean(s && s.getBoundingClientRect().width > 0)
          )
        },
        undefined,
        { timeout: 15000 }
      )

      // 在页面中执行 Canvas 缺口定位计算
      const res = (await page.evaluate(SOLVER_JS)) as SolverResult
      if (!res || res.targetX <= 0) {
        onLog?.(`缺口坐标计算未命中 (targetX=${res?.targetX})，重试中...`)
        await page.waitForTimeout(1500)
        continue
      }

      const dl = res.displayLeft
      const sx = res.sliderX + 10
      const sy = res.sliderY + res.sliderH / 2
      const track = res.sliderW
      const maxPz = res.bgDisplayW - 52

      onLog?.(
        `精准识别缺口 X: ${res.targetX}px (算法: ${res.method}, 相对偏移: ${Math.round(dl)}px)`
      )

      // 阶段 1：鼠标定位并按下
      await page.mouse.move(sx, sy)
      await page.waitForTimeout(80)
      await page.mouse.down()
      await page.waitForTimeout(40)

      // 阶段 2：模拟人类粗拖动
      const frac = dl / Math.max(maxPz, 1)
      let cx = sx + frac * track
      await page.mouse.move(cx, sy, { steps: 10 })
      await page.waitForTimeout(120)

      // 阶段 3：闭环自适应微调 (60 步内微调至误差 <= 2px)
      for (let step = 0; step < 60; step++) {
        const cur = await page.evaluate(
          () =>
            parseFloat((document.querySelector('#aliyunCaptcha-puzzle') as HTMLElement)?.style.left) ||
            0
        )
        const rem = dl - cur
        if (Math.abs(rem) <= 2) {
          break
        }
        const delta = Math.max(-50, Math.min(50, rem * (track / Math.max(maxPz, 1))))
        cx += delta + (Math.random() - 0.5) * 2
        const cy = sy + (Math.random() - 0.5) * 2
        await page.mouse.move(cx, cy, { steps: 5 })
        await page.waitForTimeout(20)
      }

      // 松开鼠标
      await page.mouse.up()
      await page.waitForTimeout(2500)

      // 校验结果
      if (await isCaptchaSolved(page)) {
        onLog?.(`🎉 阿里云滑块验证通过！`)
        return true
      }

      onLog?.(`本次滑块未通过，准备重试...`)
    } catch (e: any) {
      onLog?.(`滑块处理发生异常: ${e?.message || e}`)
    }

    await page.waitForTimeout(1200)
  }

  return false
}

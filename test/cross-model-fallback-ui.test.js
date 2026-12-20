/**
 * @file cross-model-fallback-ui.test.js
 * @description G3 UI 断言：跨模型回退复选框的组件级测试 + 表单字段贯通契约。
 *
 * 📖 web/ 没有组件测试框架（无 vitest），且装新依赖需用户请示，所以：
 *   - 组件用纯 React.createElement 写（CrossModelFallbackToggle.js），本测试
 *     用 react-dom/server 的 renderToStaticMarkup 真渲染断言勾选态与文案；
 *   - RouterView.jsx 的接线（渲染组件、PUT /sets/:name、i18n 词条）用源码
 *     契约断言兜底。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { CrossModelFallbackToggle, crossModelFallbackPutBody } from '../web/src/components/router/CrossModelFallbackToggle.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('G3 UI: checkbox renders checked only when crossModelFallback is explicitly true', () => {
  const on = renderToStaticMarkup(createElement(CrossModelFallbackToggle, {
    enabled: true,
    label: '指定模型不可用时轮换到组内其他模型',
  }))
  assert.ok(on.includes('checked'), 'enabled=true must render a checked checkbox')
  assert.ok(on.includes('指定模型不可用时轮换到组内其他模型'), 'the Chinese label must render')

  const off = renderToStaticMarkup(createElement(CrossModelFallbackToggle, { enabled: false, label: 'x' }))
  assert.ok(!off.includes('checked'), 'enabled=false (strict default) must render unchecked')

  const absent = renderToStaticMarkup(createElement(CrossModelFallbackToggle, { label: 'x' }))
  assert.ok(!absent.includes('checked'), 'missing field (strict default) must render unchecked')

  const disabled = renderToStaticMarkup(createElement(CrossModelFallbackToggle, { enabled: true, disabled: true, label: 'x' }))
  assert.ok(disabled.includes('disabled'), 'saving state must disable the checkbox')
})

test('G3 UI: the PUT body builder is the single source of the submitted field', () => {
  assert.deepEqual(crossModelFallbackPutBody(false), { crossModelFallback: true }, 'strict → toggling ON submits true')
  assert.deepEqual(crossModelFallbackPutBody(true), { crossModelFallback: false }, 'fallback → toggling OFF submits false')
  assert.deepEqual(crossModelFallbackPutBody(undefined), { crossModelFallback: true }, 'absent field is strict, so toggling submits true')
})

test('G3 UI: RouterView wires the toggle to PUT /sets/:name with the shared body builder', () => {
  const source = readFileSync(join(ROOT, 'web/src/components/router/RouterView.jsx'), 'utf8')
  assert.ok(source.includes("from './CrossModelFallbackToggle.js'"), 'RouterView must import the toggle component')
  assert.ok(source.includes('crossModelFallbackPutBody('), 'the PUT body must come from the shared builder')
  assert.ok(source.includes('onToggle={handleToggleCrossModelFallback}'), 'checkbox change must drive the handler')
  assert.ok(source.includes("label={t('router.crossModelFallback')}"), 'label must come from i18n')
  assert.ok(source.includes("enabled={activeSet?.crossModelFallback === true}"), 'checked state must read the per-set field')
})

test('G3 UI: i18n carries the Chinese label and hint in both locales', async () => {
  const zh = (await import('../src/core/i18n/locales/zh-CN.js')).default
  const en = (await import('../src/core/i18n/locales/en.js')).default
  assert.equal(zh['router.crossModelFallback'], '指定模型不可用时轮换到组内其他模型')
  assert.ok(zh['router.crossModelFallbackHint'], 'zh hint must exist')
  assert.ok(en['router.crossModelFallback'], 'en label must exist')
  assert.ok(en['router.crossModelFallbackHint'], 'en hint must exist')
})

/**
 * @file CrossModelFallbackToggle.js
 * @description G3 分组编辑表单的「跨模型回退」复选框。
 *
 * 📖 crossModelFallback（按分组持久化在 config JSON 的组条目上）：
 *   - true  = 点名模型的所有同名席都不可用时，允许轮换到组内其他模型席（池语义）；
 *   - false = 严格（默认）：锁定点名模型，耗尽即 503 no_healthy_seat_for_model。
 *
 * 📖 用 React.createElement 而非 JSX：这个小组件要被 node --test 直接渲染
 * （react-dom/server），不引入 JSX 构建步骤依赖。其余表单结构仍在 RouterView.jsx。
 */

import { createElement } from 'react'

// 📖 表单提交体的唯一构造点：UI 的 PUT 请求与组件级测试共用，保证字段贯通
// （PUT /sets/:name 接受该字段，normalizeRouterConfig 负责布尔校验）。
export function crossModelFallbackPutBody(current) {
  return { crossModelFallback: current !== true }
}

export function CrossModelFallbackToggle({ enabled, disabled, onToggle, label, title }) {
  return createElement(
    'label',
    { className: 'cross-model-fallback-toggle', style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px' } },
    createElement('input', {
      type: 'checkbox',
      checked: enabled === true,
      disabled: disabled === true,
      onChange: onToggle,
      title: title || undefined,
      'data-testid': 'cross-model-fallback-toggle',
    }),
    label,
  )
}

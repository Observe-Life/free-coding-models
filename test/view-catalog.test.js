/**
 * @file test/view-catalog.test.js
 * @description Guard test: the shared view catalog is the single source of truth
 * for routable view ids. Header.jsx / CommandPalette.jsx / App.jsx render branches
 * must all stay inside it (prevents the VALID_VIEWS drift bug, review S1-2 / D5).
 *
 * 📖 Run with: node --test test/view-catalog.test.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { VIEW_IDS } from '../web/src/hooks/viewCatalog.js'
import { VALID_VIEWS } from '../web/src/hooks/urlState.constants.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WEB_SRC = join(__dirname, '..', 'web', 'src')

function readSrc(rel) {
  return readFileSync(join(WEB_SRC, rel), 'utf8')
}

// 📖 Extract every `currentView === 'x'` render branch from App.jsx.
function extractAppViewBranches() {
  const src = readSrc('App.jsx')
  const ids = new Set()
  for (const match of src.matchAll(/currentView\s*===\s*'([^']+)'/g)) {
    ids.add(match[1])
  }
  return ids
}

// 📖 Extract view ids passed to onNavigate(...) in a source file.
function extractOnNavigateIds(rel) {
  const src = readSrc(rel)
  const ids = new Set()
  for (const match of src.matchAll(/onNavigate(?:\?\.)?\(\s*'([^']+)'\s*\)/g)) {
    ids.add(match[1])
  }
  return ids
}

// 📖 Extract `id: 'x'` fields (Header's NAV_ITEMS / MENU_ITEMS carry view ids
// that are later passed to onNavigate(item.id)).
function extractItemIdFields(rel) {
  const src = readSrc(rel)
  const ids = new Set()
  for (const match of src.matchAll(/id:\s*'([^']+)'/g)) {
    ids.add(match[1])
  }
  return ids
}

describe('view catalog single source (deep-link guard)', () => {
  it('catalog has the full 11-view set including router-v2', () => {
    assert.deepEqual(
      [...VIEW_IDS].sort(),
      ['analytics', 'changelog', 'dashboard', 'help', 'install-endpoints', 'installed-models',
        'playground', 'recommend', 'router', 'router-v2', 'settings'].sort(),
    )
  })

  it('VALID_VIEWS is derived from the catalog (no second list)', () => {
    assert.equal(VALID_VIEWS.size, VIEW_IDS.size)
    for (const id of VIEW_IDS) {
      assert.ok(VALID_VIEWS.has(id), `VALID_VIEWS must contain ${id}`)
    }
  })

  it('every App.jsx render branch is in the catalog', () => {
    const branches = extractAppViewBranches()
    assert.ok(branches.size >= VIEW_IDS.size, 'App.jsx must render every catalog view')
    for (const id of branches) {
      assert.ok(VIEW_IDS.has(id), `App.jsx renders unknown view ${id}`)
    }
  })

  it('every Header.jsx nav/menu id is in the catalog', () => {
    const ids = new Set([
      ...extractOnNavigateIds('components/layout/Header.jsx'),
      ...extractItemIdFields('components/layout/Header.jsx'),
    ])
    for (const id of ids) {
      assert.ok(VIEW_IDS.has(id), `Header.jsx navigates to unknown view ${id}`)
    }
  })

  it('every CommandPalette.jsx navigation target is in the catalog', () => {
    for (const id of extractOnNavigateIds('components/palette/CommandPalette.jsx')) {
      assert.ok(VIEW_IDS.has(id), `CommandPalette.jsx navigates to unknown view ${id}`)
    }
  })
})

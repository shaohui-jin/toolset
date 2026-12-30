import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultRecordingName,
  sanitizeRecordingName,
  sourceKindOf
} from '../../src/shared/recording.ts'

test('录屏：默认文件名、文件名清洗与来源类型', () => {
  assert.equal(defaultRecordingName(new Date(2026, 0, 2, 3, 4, 5)), '录屏-20260102-030405.webm')
  assert.equal(sanitizeRecordingName('a/b<c>:"d|e?*f'), 'a_b_c___d_e__f.webm')
  assert.equal(sanitizeRecordingName('录屏'), '录屏.webm')
  assert.equal(sanitizeRecordingName('  demo.WEBM  '), 'demo.WEBM')
  assert.equal(sanitizeRecordingName('...'), '录屏.webm')
  assert.equal(sanitizeRecordingName(''), '录屏.webm')
  assert.equal(sourceKindOf('screen:0:0'), 'screen')
  assert.equal(sourceKindOf('window:12345:0'), 'window')
})

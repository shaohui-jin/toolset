import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertHashPath, hashFile } from '../../src/main/file-hash.ts'

test('计算 SHA-256 与 MD5，大小取自文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-hash-'))
  try {
    const file = join(root, 'hello.txt')
    writeFileSync(file, 'hello', 'utf8')
    const result = await hashFile(file)
    assert.equal(result.path, file)
    assert.equal(result.size, 5)
    assert.equal(result.sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    assert.equal(result.md5, '5d41402abc4b2a76b9719d911017c592')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('空文件也能算', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-hash-'))
  try {
    const file = join(root, 'empty.bin')
    writeFileSync(file, '')
    const result = await hashFile(file)
    assert.equal(result.size, 0)
    assert.equal(result.sha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    assert.equal(result.md5, 'd41d8cd98f00b204e9800998ecf8427e')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('不存在的文件、目录与相对路径都被拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-hash-'))
  try {
    await assert.rejects(() => hashFile(join(root, 'nope.txt')), /不存在/)
    const dir = join(root, 'sub')
    mkdirSync(dir)
    await assert.rejects(() => hashFile(dir), /只能对文件/)
    await assert.rejects(() => hashFile('relative.txt'), /路径无效/)
    assert.throws(() => assertHashPath(''), /路径无效/)
    assert.throws(() => assertHashPath(123), /路径无效/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

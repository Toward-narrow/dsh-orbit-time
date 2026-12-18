/**
 * DPAPI vault for the optional "remember the campus account" switch.
 *
 * The same technique the network-DDL reader already uses: PowerShell's
 * `ConvertFrom-SecureString` ties the ciphertext to the current Windows account
 * on this machine, so copying `credentials.json` to another box yields nothing.
 * If PowerShell is unavailable the vault refuses to remember rather than falling
 * back to plain text — "remember" is a convenience, never a plaintext password.
 *
 * The vault is intentionally its own small module instead of importing the
 * network reader's: that one is private to its package, and the timetable reader
 * has to stay droppable into `lib/timetable/` on its own.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function runPowerShell(script, stdin) {
  return new Promise((resolve) => {
    let child = null
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ ok: false, error: error?.message ?? String(error), stdout: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => resolve({ ok: false, error: error?.message ?? String(error), stdout }))
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true, stdout: stdout.replace(/\r?\n$/, ''), stderr })
      else resolve({ ok: false, error: stderr.trim() || `powershell 退出码 ${code}`, stdout })
    })
    try {
      child.stdin.end(String(stdin ?? ''), 'utf8')
    } catch {
      /* the close handler reports the failure */
    }
  })
}

const ENCRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$secret = [Console]::In.ReadToEnd()',
  'if ([string]::IsNullOrEmpty($secret)) { throw "空密码" }',
  '$secure = ConvertTo-SecureString -String $secret -AsPlainText -Force',
  'ConvertFrom-SecureString -SecureString $secure',
].join('\n')

const DECRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$hex = [Console]::In.ReadToEnd()',
  '$secure = ConvertTo-SecureString -String $hex.Trim()',
  '$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
  'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }',
].join('\n')

export function createVault(root) {
  const path = join(root, 'credentials.json')

  function readAll() {
    try {
      if (!existsSync(path)) return {}
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      return parsed !== null && typeof parsed === 'object' && typeof parsed.accounts === 'object' && parsed.accounts !== null ? parsed.accounts : {}
    } catch {
      return {}
    }
  }

  function writeAll(accounts) {
    mkdirSync(root, { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, accounts }, null, 2), 'utf8')
  }

  return {
    path,
    async save(id, username, password) {
      const encrypted = await runPowerShell(ENCRYPT_SCRIPT, password)
      if (!encrypted.ok) return { ok: false, error: encrypted.error }
      const accounts = readAll()
      accounts[id] = { username: String(username ?? '').slice(0, 120), dpapi: encrypted.stdout.trim(), savedAt: new Date().toISOString() }
      writeAll(accounts)
      return { ok: true }
    },
    async load(id) {
      const entry = readAll()[id]
      if (entry === undefined || typeof entry.dpapi !== 'string' || entry.dpapi === '') return null
      const plain = await runPowerShell(DECRYPT_SCRIPT, entry.dpapi)
      if (!plain.ok) return { username: entry.username, password: '', error: plain.error }
      return { username: entry.username, password: plain.stdout }
    },
    list() {
      return Object.entries(readAll()).map(([id, entry]) => ({
        schoolId: id,
        username: String(entry?.username ?? ''),
        savedAt: String(entry?.savedAt ?? ''),
      }))
    },
    forget(id) {
      const accounts = readAll()
      if (accounts[id] === undefined) return false
      delete accounts[id]
      writeAll(accounts)
      return true
    },
  }
}

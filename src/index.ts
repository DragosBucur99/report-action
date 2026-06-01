/**
 * PW Report GitHub Action
 *
 * Flow:
 * 1. Optionally merge blob reports into a single HTML report
 * 2. Zip the playwright-report folder
 * 3. POST /api/v1/ingest/init with GitHub OIDC token
 * 4. PUT the zip to the presigned R2 URL
 * 5. POST /api/v1/ingest/complete
 * 6. Set outputs and write to step summary
 */

import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as github from '@actions/github'
import { HttpClient } from '@actions/http-client'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import { createZipBuffer } from './zip.js'

const http = new HttpClient('pw-saas-action/1.0')

async function getOidcToken(audience: string): Promise<string> {
  const tokenUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!tokenUrl || !requestToken) {
    throw new Error(
      'OIDC token not available. Ensure `permissions: id-token: write` is set in your workflow.',
    )
  }
  const url = `${tokenUrl}&audience=${encodeURIComponent(audience)}`
  const res = await http.getJson<{ value: string }>(url, {
    Authorization: `Bearer ${requestToken}`,
  })
  if (!res.result?.value) throw new Error('Failed to obtain OIDC token')
  return res.result.value
}

async function run() {
  try {
    const apiUrl = core.getInput('api-url').replace(/\/$/, '')
    const reportPath = core.getInput('report-path')
    const visibility = core.getInput('visibility')
    const workingDir = core.getInput('working-directory') || '.'
    const mergeReports = core.getInput('merge-reports') === 'true'
    const blobReportsPath = core.getInput('blob-reports-path')

    const ctx = github.context
    const repo = `${ctx.repo.owner}/${ctx.repo.repo}`
    const sha = ctx.sha
    const runId = String(ctx.runId)
    const runAttempt = parseInt(process.env.GITHUB_RUN_ATTEMPT ?? '1')
    const branch = ctx.ref?.replace('refs/heads/', '') ?? null
    let prNumber: number | null = null

    if (ctx.payload.pull_request) {
      prNumber = ctx.payload.pull_request.number
    } else if (ctx.eventName === 'push') {
      // Try to infer from environment (not always available for push events)
      prNumber = null
    }

    const absoluteReportPath = path.resolve(workingDir, reportPath)

    // Optionally merge blob reports
    if (mergeReports) {
      const absoluteBlobPath = path.resolve(workingDir, blobReportsPath)
      core.info(`Merging blob reports from ${absoluteBlobPath}...`)
      await exec.exec('npx', [
        'playwright',
        'merge-reports',
        '--reporter',
        'html',
        absoluteBlobPath,
      ], {
        env: {
          ...process.env,
          PLAYWRIGHT_HTML_REPORT: absoluteReportPath,
        },
      })
    }

    if (!fs.existsSync(absoluteReportPath)) {
      throw new Error(`Report path not found: ${absoluteReportPath}`)
    }

    core.info('Obtaining GitHub Actions OIDC token...')
    const oidcToken = await getOidcToken('pw-saas')

    core.info('Zipping report...')
    const zipBuffer = await createZipBuffer(absoluteReportPath)
    const checksum = crypto.createHash('sha256').update(zipBuffer).digest('hex')
    core.info(`Report size: ${(zipBuffer.length / 1024).toFixed(1)} KB`)

    core.info('Initialising upload...')
    const initRes = await http.postJson<{
      reportId: string
      uploadId: string
      uploadUrl: string
      reportSlug: string
      error?: string
    }>(`${apiUrl}/api/v1/ingest/init`, {
      oidcToken,
      repo,
      prNumber,
      sha,
      branch,
      runId,
      runAttempt,
      shardIndex: 0,
      totalShards: 1,
      visibility,
    })

    if (!initRes.result?.reportId) {
      const errMsg = initRes.result?.error ?? 'Unknown error from ingest/init'

      // Special case: private repo requires paid plan
      if (initRes.statusCode === 402) {
        core.warning(`[pw-saas] ${errMsg}`)
        return
      }
      throw new Error(`ingest/init failed (${initRes.statusCode}): ${errMsg}`)
    }

    const { reportId, uploadId, uploadUrl } = initRes.result

    core.info('Uploading report to storage...')
    const uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      body: zipBuffer as unknown as BodyInit,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(zipBuffer.length),
      },
    })
    if (!uploadResponse.ok) {
      throw new Error(`Upload failed: ${uploadResponse.status} ${uploadResponse.statusText}`)
    }

    core.info('Completing upload...')
    const completeRes = await http.postJson<{
      reportUrl: string
      status: string
      error?: string
    }>(`${apiUrl}/api/v1/ingest/complete`, {
      reportId,
      uploadId,
      checksumSha256: checksum,
      sizeBytes: zipBuffer.length,
    })

    if (!completeRes.result?.reportUrl) {
      throw new Error(`ingest/complete failed: ${completeRes.result?.error ?? 'Unknown'}`)
    }

    const reportUrl = completeRes.result.reportUrl

    core.setOutput('report-url', reportUrl)
    core.setOutput('report-id', reportId)

    // Write to GitHub Step Summary
    await core.summary
      .addHeading('Playwright Report')
      .addTable([
        [
          { data: 'Link', header: true },
          { data: 'Status', header: true },
          { data: 'Commit', header: true },
        ],
        [
          `[View Report](${reportUrl})`,
          'Processing...',
          sha.slice(0, 7),
        ],
      ])
      .addRaw(`\n🔗 **[View Playwright Report](${reportUrl})**\n`)
      .write()

    core.info(`✅ Report uploaded: ${reportUrl}`)
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error))
  }
}

run()

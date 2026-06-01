import * as fs from 'fs'
import * as path from 'path'
import AdmZip from 'adm-zip'

export async function createZipBuffer(dirOrFile: string): Promise<Buffer> {
  const stat = fs.statSync(dirOrFile)

  if (stat.isFile()) {
    // Already a zip
    return fs.readFileSync(dirOrFile)
  }

  const zip = new AdmZip()
  addDirectoryToZip(zip, dirOrFile, '')
  return zip.toBuffer()
}

function addDirectoryToZip(zip: AdmZip, dirPath: string, prefix: string) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    const zipPath = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      addDirectoryToZip(zip, fullPath, zipPath)
    } else {
      zip.addLocalFile(fullPath, prefix)
    }
  }
}

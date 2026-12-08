/*
 * The signtool.exe a signed Windows build hands Squirrel, compiled with Bun
 * by `squirrelSigningVendor` in win32.ts.
 *
 * Squirrel signs the executables it makes while it packs, which are the
 * launcher stub, its own Update.exe in the package and in Setup.exe, and
 * Setup.exe, by running `signtool.exe sign <signWithParams> "<file>"` from
 * its vendor folder. The real signtool cannot reach a certificate in Azure
 * Key Vault, so this one takes the file, the last argument, and signs it
 * with AzureSignTool. The AZURE_* variables reach it through Squirrel's
 * environment rather than signWithParams, which electron-winstaller logs
 * as part of Squirrel's command line.
 */

import { azureSigner } from './windowsSign'

const file = process.argv.at(-1)
const sign = azureSigner(process.env)
if (process.argv[2] !== 'sign' || !file || !sign) {
  console.error('Usage: signtool.exe sign <params> <file>, with the five AZURE_* variables set')
  process.exit(1)
}
await sign(file)
console.log(`Signed ${file}`)

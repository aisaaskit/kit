#!/usr/bin/env node
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const cliEntryPath = require.resolve('@aisaaskit/cli')
const cliBinUrl = pathToFileURL(join(dirname(cliEntryPath), 'bin.js')).href
await import(cliBinUrl)

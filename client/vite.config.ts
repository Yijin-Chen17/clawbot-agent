import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function optimizeLucideImports(): Plugin {
  const iconMap = new Map<string, string>()

  return {
    name: 'optimize-lucide-imports',
    enforce: 'pre',
    buildStart() {
      if (iconMap.size > 0) return
      const entryPath = path.resolve(import.meta.dirname, 'node_modules/lucide-react/dist/esm/lucide-react.mjs')
      if (!fs.existsSync(entryPath)) return
      const content = fs.readFileSync(entryPath, 'utf8')
      const re = /export\s*\{([^}]+)\}\s*from\s*'\.\/icons\/([^']+)\.mjs'\s*;?/g
      let match: RegExpExecArray | null
      while ((match = re.exec(content)) !== null) {
        const iconSlug = match[2]
        for (const part of match[1].split(',')) {
          const asMatch = part.trim().match(/^default\s+as\s+([A-Za-z0-9_$]+)$/)
          if (asMatch) {
            iconMap.set(asMatch[1], `lucide-react/icons/${iconSlug}`)
          }
        }
      }
    },
    transform(code, id) {
      if (iconMap.size === 0 || id.includes('node_modules') || !/\.[jt]sx?$/.test(id) || !code.includes('lucide-react')) {
        return null
      }
      const importRe = /import\s*\{([^}]+)\}\s*from\s*['"]lucide-react['"]\s*;?/g
      if (!importRe.test(code)) return null
      importRe.lastIndex = 0

      let changed = false
      const transformed = code.replace(importRe, (fullMatch, specifiersRaw: string) => {
        const directImports: string[] = []
        const typeSpecifiers: string[] = []
        const fallbackSpecifiers: string[] = []

        for (const rawPart of specifiersRaw.split(',')) {
          const part = rawPart.trim()
          if (!part) continue
          if (part.startsWith('type ')) {
            typeSpecifiers.push(part.slice(5).trim())
            continue
          }
          const aliasMatch = part.match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/)
          if (aliasMatch && iconMap.has(aliasMatch[1])) {
            const localName = aliasMatch[2] || aliasMatch[1]
            directImports.push(`import ${localName} from '${iconMap.get(aliasMatch[1])}';`)
            changed = true
          } else {
            fallbackSpecifiers.push(part)
          }
        }

        if (!changed) return fullMatch
        const lines = [...directImports]
        if (typeSpecifiers.length > 0) {
          lines.push(`import type { ${typeSpecifiers.join(', ')} } from 'lucide-react';`)
        }
        if (fallbackSpecifiers.length > 0) {
          lines.push(`import { ${fallbackSpecifiers.join(', ')} } from 'lucide-react';`)
        }
        return lines.join('\n')
      })

      return changed ? { code: transformed, map: null } : null
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [optimizeLucideImports(), react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
              return 'react-vendor';
            }
            if (id.includes('/lucide-react/')) {
              return 'icons-vendor';
            }
            if (id.includes('/axios/')) {
              return 'http-vendor';
            }
          }
        },
      },
    },
  },
  server: {
    port: 5178,
    strictPort: true,
    host: '0.0.0.0',
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})

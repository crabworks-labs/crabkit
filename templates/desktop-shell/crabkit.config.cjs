'use strict'

module.exports = {
  entry: 'src/App.vue',
  app: {
    identifier: 'com.example.crabkit-desktop',
    name: 'CrabKit Desktop App',
    version: '0.1.0',
  },
  window: {
    title: 'CrabKit Desktop App',
    width: 1080,
    height: 700,
    minWidth: 640,
    minHeight: 420,
    resizable: true,
    decorations: false,
    center: true,
  },
  colorScheme: 'system',
  reducedMotion: 'system',
}

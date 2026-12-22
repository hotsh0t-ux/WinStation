// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
//
// Build step: puts icon.ico on the finished .exe. electron-builder normally does this itself, but that
// needs a download that fails on some PCs (the "symbolic link" error), so we do it with the small
// "rcedit" package instead.
const path = require('path');
module.exports = async function (context) {
  if (context.electronPlatformName !== 'win32') return;
  const mod = require('rcedit');
  const rcedit = mod.rcedit || mod.default || mod;
  const exe = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe');
  await rcedit(exe, { icon: path.join(context.packager.projectDir, 'icon.ico') });
  console.log('  • icon applied to', path.basename(exe));
};

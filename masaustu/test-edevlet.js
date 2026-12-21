// Geliştirme testi: npx electron test-edevlet.js <IMEI>
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { sorgula } = require('./edevlet');

app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.whenReady().then(async () => {
  const r = await sorgula(process.argv[process.argv.length - 1], null);
  if (r.ekranGoruntusu) {
    fs.writeFileSync(path.join(process.env.TEST_CIKTI || '.', 'edevlet-test.jpg'), Buffer.from(r.ekranGoruntusu.split(',')[1], 'base64'));
    r.ekranGoruntusu = `<${r.ekranGoruntusu.length} karakter>`;
  }
  console.log(JSON.stringify(r, null, 2));
  setTimeout(() => app.quit(), 3000);
});

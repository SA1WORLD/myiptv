const { app, BrowserWindow } = require("electron");
const path = require("node:path");

const smokeTest = process.argv.includes("--smoke-test");
if (smokeTest && process.env.ALKHULAIFI_TEST_PROFILE) {
  app.setPath("userData", process.env.ALKHULAIFI_TEST_PROFILE);
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: !smokeTest,
    backgroundColor: "#000000",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    if (smokeTest) {
      const loaded = await window.webContents.executeJavaScript(
        "document.querySelector('#login').open && typeof Hls === 'function' && Boolean(localStorage.getItem('deviceId'))",
      );
      app.exit(loaded ? 0 : 1);
    }
  } catch (error) {
    console.error(error.message);
    app.exit(1);
  }
});

app.on("window-all-closed", () => app.quit());

const {app,BrowserWindow}=require('electron');
app.whenReady().then(()=>{const w=new BrowserWindow({width:1440,height:900,backgroundColor:'#000000',webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});w.setMenuBarVisibility(false);w.loadFile('index.html');w.webContents.setWindowOpenHandler(()=>({action:'deny'}));});
app.on('window-all-closed',()=>app.quit());

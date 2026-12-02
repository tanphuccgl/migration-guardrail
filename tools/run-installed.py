from pathlib import Path
import subprocess,tempfile,json
r=Path(__file__).resolve().parent.parent;(r/'reports').mkdir(exist_ok=True)
p=Path(tempfile.mkdtemp(prefix='mg-',dir='/tmp'));cli='/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
install=subprocess.run([cli,'--user-data-dir',str(p/'user'),'--extensions-dir',str(p/'extensions'),'--install-extension',str(r/'migration-guardrail-1.0.0.vsix'),'--force'],capture_output=True,text=True)
if install.returncode:print(install.stdout,install.stderr);raise SystemExit(install.returncode)
cmd=['/Applications/Visual Studio Code.app/Contents/MacOS/Code','--user-data-dir='+str(p/'user'),'--extensions-dir='+str(p/'extensions'),'--skip-welcome','--skip-release-notes','--disable-workspace-trust','--disable-gpu','--remote-debugging-port=19114','--extensionDevelopmentPath='+str(r/'tools/test-runner'),'--extensionTestsPath='+str(r/'test-host.js')]
with (r/'reports/installed-host.log').open('w') as log:result=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT)
(r/'reports/installed.json').write_text(json.dumps({'passed':result.returncode==0,'install_output':install.stdout.strip()},indent=2))
print('Installed VSIX host exit:',result.returncode)
if result.returncode:print((r/'reports/installed-host.log').read_text()[-4000:])
raise SystemExit(result.returncode)

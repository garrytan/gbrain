#!/usr/bin/python3
"""Run repository checks without inherited credentials or a configured brain."""
import argparse, os, pathlib, subprocess, tempfile
p=argparse.ArgumentParser()
p.add_argument('--repo', required=True)
p.add_argument('--label', required=True)
p.add_argument('--postgres', action='store_true')
p.add_argument('--addon')
p.add_argument('--tally-out')
p.add_argument('--managed', action='store_true')
p.add_argument('command', nargs=argparse.REMAINDER)
a=p.parse_args()
root=pathlib.Path('/var/tmp/parts89-successor')
root.mkdir(parents=True, exist_ok=True)
home=pathlib.Path(tempfile.mkdtemp(prefix=a.label+'-', dir=root))
(home/'.gbrain').mkdir()
e={'PATH':os.environ['PATH'],'HOME':str(home),'GBRAIN_HOME':str(home/'.gbrain'),'TMPDIR':'/var/tmp','LANG':'en_US.UTF-8','LC_ALL':'en_US.UTF-8','GBRAIN_INIT_SKIP_FIRST_RUN':'1','GBRAIN_NO_ONBOARD_NUDGE':'1','CARGO_HOME':'/home/ubuntu/.cargo','RUSTUP_HOME':'/home/ubuntu/.rustup','CARGO_TARGET_DIR':str(root/('cargo-'+pathlib.Path(a.repo).name))}
if a.tally_out: e['GBRAIN_TEST_PARITY_TALLY_OUT']=a.tally_out
if a.managed: e['GBRAIN_TEST_RUST_MANAGED']='1'
if a.postgres:
 e.update(DATABASE_URL='postgresql://ubuntu@127.0.0.1:55489/parts89_enus_test',GBRAIN_TEST_ALLOW_DATABASE_URL='1')
if a.addon:
 e.update(GBRAIN_TEST_RUST_ADDON_REQUIRED='1',GBRAIN_TEST_RUST_ARM='1',GBRAIN_RUST_ENGINE_ADDON=a.addon,GBRAIN_TEST_RUST_ENGINE_ADDON=a.addon)
cmd=a.command[1:] if a.command[:1]==['--'] else a.command
try:
 r=subprocess.run(cmd,cwd=a.repo,env=e)
 raise SystemExit(r.returncode)
finally:
 import shutil
 shutil.rmtree(home)

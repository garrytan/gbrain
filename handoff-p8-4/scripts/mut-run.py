import sys, subprocess, shutil, os
os.chdir('/code/garrytan/gbrain-p8')
name, path, old, new, test = sys.argv[1:6]
src = open(path).read()
assert src.count(old) == 1, (name, src.count(old))
shutil.copy(path, f'/var/tmp/p8/mut/{name}.bak')
try:
    open(path, 'w').write(src.replace(old, new))
    env = dict(os.environ, PGURL='postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test_p8_1')
    r = subprocess.run(['bash', '/var/tmp/p8/scripts/pt.sh', '/var/tmp/p8/addon-links1.node', f'/var/tmp/p8/logs/MUT-{name}.log', test], env=env, capture_output=True, text=True)
    print(f'== {name}\n{r.stdout}')
finally:
    shutil.copy(f'/var/tmp/p8/mut/{name}.bak', path)
    assert open(path).read() == src

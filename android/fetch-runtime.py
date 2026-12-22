#!/usr/bin/env python3
"""Collect Node.js and git for Android from Termux's official packages and make them relocatable.

Usage: fetch-runtime.py ARCH OUT_DIR      ARCH is aarch64, arm or x86_64

Android only extracts and allows running files named lib*.so from an APK, and looks libraries up by
exact name. So every library loses its version suffix and every reference to it is rewritten.
"""
import hashlib, os, re, shutil, subprocess, sys, tempfile

REPO = 'https://packages.termux.dev/apt/termux-main'
SKIP = {'resolv-conf', 'less', 'ca-certificates', 'termux-tools'}
PROGRAMS = {'bin/node': 'libonnie_node.so', 'bin/git': 'libonnie_git.so', 'libexec/git-core/git-remote-http': 'libonnie_git_remote_http.so'}


def curl(url):
    return subprocess.run(['curl', '-sSfL', '--retry', '3', url], check=True, capture_output=True).stdout


def main(arch, out):
    index = {}
    for block in curl(f'{REPO}/dists/stable/main/binary-{arch}/Packages').decode().split('\n\n'):
        f = dict(re.findall(r'^([\w-]+): (.*)$', block, re.M))
        if f:
            index[f['Package']] = f
    want, seen = ['nodejs-lts', 'git'], []
    while want:
        p = want.pop()
        if p in seen or p in SKIP or p not in index:
            continue
        seen.append(p)
        want += [d.strip().split(' ')[0] for d in index[p].get('Depends', '').split(',') if d.strip()]
    tmp = tempfile.mkdtemp(prefix='onnie-rt-')
    for p in seen:
        data = curl(f"{REPO}/{index[p]['Filename']}")
        if hashlib.sha256(data).hexdigest() != index[p]['SHA256']:
            sys.exit(f'{p}: checksum mismatch')
        deb = os.path.join(tmp, 'p.deb')
        with open(deb, 'wb') as fh:
            fh.write(data)
        subprocess.run(['dpkg-deb', '-x', deb, os.path.join(tmp, 'root')], check=True)
    usr = os.path.join(tmp, 'root/data/data/com.termux/files/usr')
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)

    dyn = lambda f: subprocess.run(['readelf', '-dW', f], capture_output=True, text=True).stdout
    needed = lambda f: re.findall(r'NEEDED.*\[(.+?)\]', dyn(f))
    flat = lambda n: 'libonnie_' + re.sub(r'\.so.*$', '', n.removeprefix('lib')).replace('.', '_').replace('+', 'x') + '.so'
    names, todo = {}, []
    for src, dst in PROGRAMS.items():
        shutil.copy(os.path.realpath(os.path.join(usr, src)), os.path.join(out, dst))
        todo.append(os.path.join(out, dst))
    done = []
    while todo:
        f = todo.pop()
        done.append(f)
        for n in needed(f):
            lib = os.path.join(usr, 'lib', n)
            if n in names or not os.path.exists(lib):
                continue  # already copied, or part of Android itself (libc, libm, libdl, liblog)
            names[n] = flat(n)
            shutil.copy(os.path.realpath(lib), os.path.join(out, names[n]))
            todo.append(os.path.join(out, names[n]))
    for f in done:
        args = []
        for n in needed(f):
            if n in names:
                args += ['--replace-needed', n, names[n]]
        if '/libonnie_' in f and os.path.basename(f) in names.values():
            args += ['--set-soname', os.path.basename(f)]
        os.chmod(f, 0o755)
        # $ORIGIN: libraries sit next to the program, wherever Android put the app.
        subprocess.run(['patchelf', *args, '--set-rpath', '$ORIGIN', '--page-size', '16384', f], check=True)
    with open(os.path.join(out, 'VERSIONS.txt'), 'w') as fh:
        fh.write(''.join(f"{p} {index[p]['Version']}\n" for p in sorted(seen)))
    os.rename(os.path.join(out, 'VERSIONS.txt'), out.rstrip('/') + '-versions.txt')
    shutil.rmtree(tmp)
    system = sorted({n for f in done for n in needed(f) if not n.startswith('libonnie_')})
    print(arch, len(done), 'files,', sum(os.path.getsize(f) for f in done) >> 20, 'MB; from Android itself:', ' '.join(system))


main(*sys.argv[1:3])

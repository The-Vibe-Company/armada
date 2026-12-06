import { chmod, chown, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { shellQuote as q } from "../../core/src/shell-quote.ts";
import { githubAcquisitionFailures } from "./github-broker.ts";
import { githubGitShim, githubToolCommands } from "./github-client.ts";

/** Trusted runtime process controls only; user readable/exec environments cannot set BASH_ENV. */
export function githubRuntimeEnvironment(
  env: { PATH?: string | undefined },
  root: string,
): { PATH: string; BASH_ENV: string } {
  if (!isAbsolute(root) || resolve(root) !== root) throw Error("github_tools_denied");
  const bin = join(root, "bin"),
    path = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  return {
    PATH: [bin, ...path.split(":").filter((entry) => entry !== bin)].join(":"),
    BASH_ENV: join(root, "shell-env.sh"),
  };
}
/** Bash reads this after login profiles as well as for ordinary noninteractive commands. No secret values. */
function githubShellEnvironmentScript(root: string): string {
  const bin = join(root, "bin");
  return `case "\${PATH-}" in ${q(bin)}|${q(bin)}:*) ;; *) export PATH=${q(bin)}:"\${PATH-/usr/local/bin:/usr/bin:/bin}" ;; esac\n`;
}

/** Private local installer. Only paths and a one-use activation key cross stdin; never argv. */
export async function prepareGitHubTools(input: Parameters<typeof installGitHubTools>[0]): Promise<void> {
  if (process.getuid?.() === 0) return installGitHubTools(input);
  const artifact = process.argv[1];
  if (!artifact) throw Error("github_tools_denied");
  // Compiled entrypoints live in Bun's virtual filesystem, not on the host.
  const self = artifact.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, artifact];
  const child = Bun.spawn(["sudo", "-n", ...self, "github-install"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/user" },
  });
  child.stdin.write(JSON.stringify(input));
  child.stdin.end();
  const receipt = await new Response(child.stdout).text();
  if ((await child.exited) || receipt !== "github_tools_installed\n") throw Error("github_tools_denied");
}
export async function runGitHubInstallMode(): Promise<void> {
  await installGitHubTools(JSON.parse(await Bun.stdin.text()) as Parameters<typeof installGitHubTools>[0]);
  process.stdout.write("github_tools_installed\n");
}

/** Runtime-local installation: no system binary replacement or privilege escalation.
 * The sandbox owner already owns this runtime and its repository-scoped GitHub authority.
 * Socket, executable shims and helper config remain owner-only; no token is persisted.
 */
export async function installUserGitHubTools(input: {
  root: string;
  activation: string;
  socket: string;
  gh: string;
  git: string;
  homes: readonly string[];
  identity?: { name: string; email: string };
}): Promise<void> {
  await mkdir(input.root, { recursive: true, mode: 0o700 });
  const directory = await lstat(input.root);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid?.() ||
    directory.mode & 0o077
  )
    throw Error("github_tools_denied");
  const bin = join(input.root, "bin");
  await mkdir(bin, { mode: 0o700, recursive: true });
  const binInfo = await lstat(bin);
  if (!binInfo.isDirectory() || binInfo.isSymbolicLink() || binInfo.uid !== directory.uid || binInfo.mode & 0o077)
    throw Error("github_tools_denied");
  async function replace(path: string, content: string, mode: number) {
    const existing = await lstat(path).catch(() => undefined);
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.uid !== directory.uid))
      throw Error("github_tools_denied");
    const temporary = `${path}.${crypto.randomUUID()}`;
    await writeFile(temporary, content, { mode, flag: "wx" });
    await rename(temporary, path);
  }
  const original = async (path: string) => {
    const saved = await lstat(`${path}.armada-original`).catch(() => undefined);
    if (saved && (saved.isSymbolicLink() || !saved.isFile())) throw Error("github_tools_denied");
    return saved ? `${path}.armada-original` : path;
  };
  const git = await original(input.git),
    gh = await original(input.gh);
  await replace(join(input.root, "shell-env.sh"), githubShellEnvironmentScript(input.root), 0o600);
  const commands = githubToolCommands(input.socket, git, gh, process);
  await replace(join(bin, "git"), githubGitShim(commands.git, git), 0o700);
  await replace(join(bin, "gh"), `#!/bin/sh\n${commands.gh} "$@"\n`, 0o700);
  for (const home of new Set(input.homes)) {
    const homeInfo = await lstat(home);
    if (!homeInfo.isDirectory() || homeInfo.isSymbolicLink() || homeInfo.uid !== directory.uid)
      throw Error("github_tools_denied");
    const config = join(home, ".gitconfig");
    const existing = await lstat(config).catch(() => undefined);
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.uid !== directory.uid))
      throw Error("github_tools_denied");
    const lock = `${config}.lock`;
    await writeFile(lock, "", { mode: 0o600, flag: "wx" }).catch(() => {
      throw Error("github_tools_denied");
    });
    try {
      const current = existing ? await readFile(config, "utf8") : "";
      await writeFile(lock, mergeManagedGitConfig(current, commands.credential, input.identity));
      await chmod(lock, existing ? existing.mode & 0o777 : 0o644);
      await rename(lock, config);
    } catch {
      await rm(lock, { force: true });
      throw Error("github_tools_denied");
    }
  }
  const response = await fetch("http://private/activate", {
    unix: input.socket,
    method: "POST",
    body: JSON.stringify({ key: input.activation }),
  });
  if (!response.ok) throw Error("github_tools_denied");
  await replace(join(input.root, "..", "github-socket"), join(dirname(input.socket), "redact.sock"), 0o600);
  await replace(join(input.root, "..", "github-native-proxy"), `#!/bin/sh\n${commands.native} "$@"\n`, 0o700);
}

const managedSections = new Map([
  ["user", new Set(["name", "email"])],
  ['credential "https://github.com"', new Set(["helper", "usehttppath"])],
]);

function gitConfigString(value: string) {
  if (/[\r\n\0]/.test(value)) throw Error("github_tools_denied");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function mergeManagedGitConfig(existing: string, helper: string, identity?: { name: string; email: string }) {
  const blocks: { section?: string; header: string[]; lines: string[] }[] = [{ header: [], lines: [] }];
  let continued = false;
  for (const line of existing.split("\n")) {
    const block = blocks.at(-1)!;
    if (continued) {
      continued = /(^|[^\\])(\\\\)*\\$/.test(line);
      continue;
    }
    const header = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\\n]|\\.)*)")?\s*\](.*)$/.exec(line);
    let body = line;
    let section = block.section;
    if (header) {
      section = `${header[1]!.toLowerCase()}${header[2] === undefined ? "" : ` "${header[2].replace(/\\(.)/g, "$1")}"`}`;
      blocks.push({ section, header: [line.slice(0, line.length - header[3]!.length)], lines: [] });
      body = header[3]!;
      if (!body.trim()) continue;
    } else if (/^\s*\[/.test(line)) {
      blocks.push({ section: line, header: [], lines: [line] });
      continue;
    }
    const key = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=|$|[;#])/.exec(body)?.[1]?.toLowerCase();
    const managed = managedSections.get(section ?? "");
    if (key && managed?.has(key) && (section !== "user" || identity)) {
      continued = /(^|[^\\])(\\\\)*\\$/.test(body);
      continue;
    }
    blocks.at(-1)!.lines.push(body);
  }
  const kept = blocks
    .filter((block) => !managedSections.has(block.section ?? "") || block.lines.some((line) => line.trim()))
    .flatMap((block) => [...block.header, ...block.lines]);
  while (kept.length && !kept.at(-1)!.trim()) kept.pop();
  return [
    ...kept,
    ...(identity
      ? ["[user]", `\tname = ${gitConfigString(identity.name)}`, `\temail = ${gitConfigString(identity.email)}`]
      : []),
    '[credential "https://github.com"]',
    '\thelper = ""',
    `\thelper = ${gitConfigString(helper)}`,
    "\tuseHttpPath = true",
    "",
  ].join("\n");
}

const systemPython = "/usr/bin/python3";
const pythonCheck = [
  systemPython,
  "-I",
  "-c",
  "import os,sys,json,socket,http.client,subprocess,re,threading,pwd,signal,time,errno,shlex",
];

async function ensurePrivilegedGitHubPython(): Promise<void> {
  const run = (argv: string[]) =>
    Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      cwd: "/",
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DEBIAN_FRONTEND: "noninteractive" },
    }).exited;
  const ready = () => run(["/usr/bin/timeout", "--signal=KILL", "1s", ...pythonCheck]);
  if ((await ready()) === 0) return;

  const repair = `umask 077
exec /usr/bin/flock -x -w 2 --no-fork /run/armada-github-python.lock /usr/bin/timeout --signal=KILL 8s /bin/sh -c '
  umask 022
  if "$@"; then exit 0; fi
  /usr/bin/apt-get -o DPkg::Lock::Timeout=5 update &&
  /usr/bin/apt-get -o DPkg::Lock::Timeout=5 -o Dpkg::Use-Pty=0 install -y --no-install-recommends --reinstall python3 python3-minimal
' sh "$@"`;
  await run(["/bin/sh", "-c", repair, "sh", ...pythonCheck]);
  if ((await ready()) !== 0) throw Error("github_tools_python_unavailable");
}

/** Code and socket address only. Credential bytes arrive exclusively on owner-private IPC. */
async function installGitHubTools(input: {
  root: string;
  activation: string;
  socket: string;
  gh: string;
  git: string;
  ghWrapper: string;
  gitWrapper: string;
  homes: readonly string[];
  identity?: { name: string; email: string };
}): Promise<void> {
  if (process.getuid?.() !== 0) throw Error("github_tools_privilege_required");
  await ensurePrivilegedGitHubPython();
  await mkdir(input.root, { recursive: true, mode: 0o700 });
  const directory = await lstat(input.root);
  if (
    directory.isSymbolicLink() ||
    !directory.isDirectory() ||
    (directory.uid !== process.getuid?.() && process.getuid?.() !== 0) ||
    directory.mode & 0o077
  )
    throw Error("github_tools_denied");
  async function preserve(path: string) {
    const original = `${path}.armada-original`;
    const saved = await lstat(original).catch(() => undefined);
    if (saved) {
      if (saved.isSymbolicLink() || !saved.isFile()) throw Error("github_tools_denied");
      return original;
    }
    const current = await lstat(path);
    if (current.isSymbolicLink() || !current.isFile()) throw Error("github_tools_denied");
    await rename(path, original);
    return original;
  }
  const ghInfo = await lstat(input.gh).catch(() => undefined);
  const ghOriginal = ghInfo ? await preserve(input.gh) : undefined;
  const gitOriginal = await preserve(input.git);
  const client = join(input.root, "client.py");
  const clientInfo = await lstat(client).catch(() => undefined);
  if (clientInfo && (clientInfo.isSymbolicLink() || !clientInfo.isFile() || clientInfo.uid !== process.getuid?.()))
    throw Error("github_tools_denied");
  const temporary = `${client}.${crypto.randomUUID()}`;
  await writeFile(temporary, `GIT_EXECUTABLE=${JSON.stringify(gitOriginal)}\n${GITHUB_CLIENT}`, {
    mode: 0o755,
    flag: "wx",
  });
  await rename(temporary, client);
  const privileged = `${systemPython} -I`;
  if (ghOriginal) {
    const wrapper = `#!/bin/sh\nexec ${privileged} ${q(client)} elevate gh ${q(input.socket)} ${q(ghOriginal)} "$@"\n`;
    const info = await lstat(input.ghWrapper).catch(() => undefined);
    if (info?.isSymbolicLink() || (info && !info.isFile())) throw Error("github_tools_denied");
    await writeFile(input.ghWrapper, wrapper, { mode: 0o755 });
    await chmod(input.ghWrapper, 0o755);
    if (input.gh !== input.ghWrapper) {
      await writeFile(input.gh, wrapper, { mode: 0o755 });
      await chmod(input.gh, 0o755);
    }
  }
  const gitInfo = await lstat(input.gitWrapper).catch(() => undefined);
  if (gitInfo?.isSymbolicLink() || (gitInfo && !gitInfo.isFile())) throw Error("github_tools_denied");
  await writeFile(
    input.gitWrapper,
    `#!/bin/sh\nexec ${privileged} ${q(client)} git-run ${q(input.socket)} ${q(gitOriginal)} "$@"\n`,
    { mode: 0o755 },
  );
  await chmod(input.gitWrapper, 0o755);
  if (input.git !== input.gitWrapper) {
    await writeFile(
      input.git,
      `#!/bin/sh\nexec ${privileged} ${q(client)} git-run ${q(input.socket)} ${q(gitOriginal)} "$@"\n`,
      { mode: 0o755 },
    );
    await chmod(input.git, 0o755);
  }
  for (const home of input.homes) {
    const env = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    const helper = `!${privileged} ${q(client)} elevate git ${q(input.socket)}`;
    for (const args of [
      ...(input.identity
        ? [
            ["user.name", input.identity.name],
            ["user.email", input.identity.email],
          ]
        : []),
      ["--replace-all", "credential.https://github.com.helper", ""],
      ["--add", "credential.https://github.com.helper", helper],
      ["credential.https://github.com.useHttpPath", "true"],
    ]) {
      const owner = (await stat(home)).uid;
      const commandArgs = [gitOriginal, "config", "--file", join(home, ".gitconfig"), ...args];
      const command = Bun.spawn(
        process.getuid?.() === 0 && owner !== 0 ? ["sudo", "-n", "-u", `#${owner}`, ...commandArgs] : commandArgs,
        {
          env,
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      if (await command.exited) throw Error("github_tools_denied");
    }
  }
  await chown(input.socket, 0, 0);
  await chmod(input.socket, 0o600);
  const response = await fetch("http://private/activate", {
    unix: input.socket,
    method: "POST",
    body: JSON.stringify({ key: input.activation }),
  });
  if (!response.ok) throw Error("github_tools_denied");
  const locator = join(input.root, "..", "github-socket");
  await writeFile(locator, join(input.root, "redact.sock"), { mode: 0o600 });
  const homeOwner = (await stat(input.homes[0] ?? input.root)).uid;
  await chown(locator, homeOwner, homeOwner);
  const proxy = join(input.root, "..", "github-native-proxy");
  await writeFile(
    proxy,
    `#!/bin/sh\nexec ${privileged} ${q(client)} native ${q(join(input.root, "redact.sock"))} "$@"\n`,
    { mode: 0o755 },
  );
  await chmod(proxy, 0o755);
}

const GITHUB_CLIENT = `import os,sys,json,socket,http.client,subprocess,re,threading,pwd,signal,time,errno,shlex
def diagnostic(error,stage):
    # Never interpolate exception text, paths, request bodies or inherited values.
    if stage=='repository_selection':
        sys.stderr.write('No repository selected or unsupported GitHub command: run inside a checkout or pass -R owner/repo.\\n');sys.stderr.flush();return
    reason='invalid_response'
    if isinstance(error,FileNotFoundError): reason='socket_missing'
    elif isinstance(error,PermissionError): reason='socket_permission_denied'
    elif isinstance(error,ConnectionRefusedError): reason='broker_not_listening'
    elif isinstance(error,(TimeoutError,socket.timeout)): reason='broker_timeout'
    elif isinstance(error,ConnectionError): reason='broker_disconnected'
    sys.stderr.write('Managed GitHub credentials unavailable ('+stage+': '+reason+').\\n');sys.stderr.flush()
def git_command_index(args):
    i=0
    while i<len(args):
        arg=args[i]
        if arg in ('-C','-c','--git-dir','--work-tree','--namespace','--config-env'):
            i+=2;continue
        if arg=='--': return i+1
        if not arg.startswith('-'): return i
        i+=1
    return len(args)
def supervised_git(executable,args,env):
    index=git_command_index(args)
    if index>=len(args): return False
    prefix=args[:index]
    command=args[index]
    # Git aliases can expand to credential fill. Resolve them using the same
    # repository/global config, without contacting the broker or executing them.
    builtins=subprocess.run([executable,'--list-cmds=builtins'],env=env,capture_output=True,text=True,check=True).stdout.splitlines()
    for _ in range(16):
        if command=='credential': return True
        if command in builtins: return False
        alias=subprocess.run([executable]+prefix+['config','--get','alias.'+command],env=env,capture_output=True,text=True)
        if alias.returncode: return False
        value=alias.stdout.strip()
        # Shell aliases may execute arbitrary credential-producing tools.
        if value.startswith('!'): return True
        words=shlex.split(value)
        if not words: return False
        offset=git_command_index(words)
        if offset>=len(words): return True
        prefix+=words[:offset]
        command=words[offset]
    return True
# Ordinary Git runs as the caller, with normal stdin/signals and no broker RPC.
# Only credential output (including aliases) and arbitrary shell aliases require
# supervised redaction. HTTPS authentication invokes the installed helper.
if len(sys.argv)>1 and sys.argv[1]=='git-run':
    env=dict(os.environ)
    env.pop('GH_TOKEN',None);env.pop('GITHUB_TOKEN',None)
    try: supervised=supervised_git(sys.argv[3],sys.argv[4:],env)
    except Exception: supervised=True
    if not supervised:
        os.execve(sys.argv[3],[sys.argv[3]]+sys.argv[4:],env)
# sudo-rs supports named preservation, not preserving the entire environment.
# Only variable NAMES cross argv; values remain in the inherited private environment.
if len(sys.argv)>1 and (sys.argv[1]=='elevate' or (sys.argv[1]=='git-run' and os.getuid()!=0)):
    names=','.join(key for key in os.environ if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',key) and not key.startswith('SUDO_'))
    os.execv('/usr/bin/sudo',['sudo','-n','--preserve-env='+names,'${systemPython}','-I',os.path.abspath(__file__)]+(sys.argv[2:] if sys.argv[1]=='elevate' else sys.argv[1:]))
local_secrets=set(value.encode() for key,value in os.environ.items() if key in ("GH_TOKEN","GITHUB_TOKEN") and value)
class Connection(http.client.HTTPConnection):
    def __init__(self,name,path=None):
        super().__init__(name)
        self.path=path or sys.argv[2]
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(20)
        self.sock.connect(self.path)
def repository(value):
    value=value.strip()
    for prefix in ('https://github.com/','ssh://git@github.com/','git@github.com:'):
        if value.startswith(prefix): value=value[len(prefix):]; break
    if value.endswith('.git'): value=value[:-4]
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',value): raise ValueError()
    return value
def api_repository(args):
    # Match gh's positional endpoint, never a flag's value. Unknown syntax is denied.
    values={'--cache','--field','-F','--header','-H','--hostname','--input','--jq','-q','--method','-X','--preview','-p','--raw-field','-f','--template','-t'}
    switches={'--include','-i','--paginate','--silent','--slurp','--verbose','--allow-escape-sequences'}
    endpoint=None
    i=0
    while i<len(args):
        arg=args[i]
        flag,separator,value=arg.partition('=')
        if flag in values:
            if not separator:
                i+=1
                if i>=len(args): raise ValueError()
                value=args[i]
            if flag=='--hostname' and value.lower()!='github.com': raise ValueError()
        elif arg in switches:
            pass
        elif arg.startswith('-'):
            raise ValueError()
        else:
            if endpoint is not None: raise ValueError()
            endpoint=arg
        i+=1
    if endpoint is None: raise ValueError()
    # No URL normalization: encoded separators, placeholders, queries, empty and
    # dot segments must not change the repository downstream after authorization.
    path=endpoint.removeprefix('/')
    parts=path.split('/')
    if len(parts)<3 or parts[0]!='repos': raise ValueError()
    if any(not re.fullmatch(r'[A-Za-z0-9_.-]+',part) or part in ('.','..') for part in parts): raise ValueError()
    return repository('/'.join(parts[1:3]))
def safe(line,stream=False):
    redaction=os.path.join(os.path.dirname(sys.argv[2]),'redact.sock')
    if sys.argv[1]=='native' and local_secrets:
        registration=Connection('private',redaction)
        registration.request('POST','/register',json.dumps([value.decode() for value in local_secrets]),{'Content-Type':'application/json'})
        reply=registration.getresponse();reply.read()
        if reply.status!=200: raise ValueError()
        registration.close()
    connection=Connection('private',redaction)
    connection.request('POST','/redact',line,{'Content-Type':'application/octet-stream','X-Armada-Stream':'1' if stream else '0'})
    response=connection.getresponse()
    raw=response.read(262145)
    if response.status!=200 or len(raw)>262144: raise ValueError()
    consumed=int(response.getheader('X-Armada-Consumed',str(len(line))))
    if consumed<0 or consumed>len(line): raise ValueError()
    connection.close()
    return raw,consumed
def execute(executable,args,env):
    uid=int(os.environ.get('SUDO_UID',os.getuid()))
    gid=int(os.environ.get('SUDO_GID',os.getgid()))
    def demote():
        if os.getuid()==0 and uid!=0:
            os.initgroups(pwd.getpwuid(uid).pw_name,gid);os.setgid(gid);os.setuid(uid)
    env={key:value for key,value in env.items() if not key.startswith('SUDO_')}
    child=subprocess.Popen([executable]+args,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,preexec_fn=demote)
    failed=[]
    stopping=threading.Event()
    def filtered(value,stream=False):
        warned=False
        while True:
            try: return safe(value,stream)
            except Exception as error:
                if sys.argv[1]!='native': raise
                if stopping.is_set(): return b'',len(value)
                if not warned: diagnostic(error,'redaction');warned=True
                # Fail closed with bounded pipe backpressure, never terminate the
                # native harness because the independent redactor is restarting.
                time.sleep(0.1)
    def forward(source,target):
        try:
            pending=b''
            while True:
                chunk=source.read1(65536)
                if not chunk: break
                pending+=chunk
                line,consumed=filtered(pending,True)
                pending=pending[consumed:]
                target.write(line); target.flush()
            if pending:
                line,_=filtered(pending)
                target.write(line); target.flush()
        except Exception as error:
            diagnostic(error,'redaction')
            failed.append(True)
            child.terminate()
    threads=[threading.Thread(target=forward,args=(child.stdout,sys.stdout.buffer)),threading.Thread(target=forward,args=(child.stderr,sys.stderr.buffer))]
    def forward_signal(sig,frame):
        stopping.set()
        try: child.send_signal(sig)
        except ProcessLookupError: pass
    for sig in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(sig,forward_signal)
    try:
        for thread in threads: thread.start()
        status=child.wait()
    finally:
        if child.poll() is None:
            child.terminate()
            try: child.wait(timeout=3)
            except subprocess.TimeoutExpired: child.kill();child.wait()
        for thread in threads: thread.join()
    if not failed and status<0:
        if -status not in (signal.SIGKILL,signal.SIGSTOP): signal.signal(-status,signal.SIG_DFL)
        os.kill(os.getpid(),-status)
    sys.exit(1 if failed else status)
try:
    stage='registration'
    if local_secrets and sys.argv[1]!='native':
        registration=Connection('private',os.path.join(os.path.dirname(sys.argv[2]),'redact.sock'))
        registration.request('POST','/register',json.dumps([value.decode() for value in local_secrets]),{'Content-Type':'application/json'})
        reply=registration.getresponse();reply.read()
        if reply.status!=200: raise ValueError()
        registration.close()
    stage='repository_selection'
    mode=sys.argv[1]
    if mode=='native':
        execute(sys.argv[3],sys.argv[4:],dict(os.environ))
    if mode=='git-run':
        env=dict(os.environ)
        env.pop('GH_TOKEN',None); env.pop('GITHUB_TOKEN',None)
        execute(sys.argv[3],sys.argv[4:],env)
    if mode=='git':
        if len(sys.argv)<4 or sys.argv[3]!='get': sys.exit(0)
        fields=dict(line.rstrip('\\n').split('=',1) for line in sys.stdin if '=' in line)
        if fields.get('protocol')!='https' or fields.get('host')!='github.com': sys.exit(0)
        repo=repository(fields.get('path',''))
    elif mode=='gh':
        args=sys.argv[4:]
        # Resolve supported leading selectors without mistaking their values for
        # commands. Unknown leading flags fail closed before any token request.
        command_index=0
        while command_index<len(args) and args[command_index].startswith('-'):
            arg=args[command_index]
            if arg in ('-R','--repo','--hostname'):
                if command_index+1>=len(args): raise ValueError()
                command_index+=2
            elif arg in ('--help','-h','--version') or arg.startswith(('--repo=','--hostname=')):
                command_index+=1
            else: raise ValueError()
        command_args=args[command_index:]
        for i,arg in enumerate(args):
            if arg=='--hostname' and (i+1>=len(args) or args[i+1].lower()!='github.com'): raise ValueError()
            if arg.startswith('--hostname=') and arg.split('=',1)[1].lower()!='github.com': raise ValueError()
            if arg.startswith(('http://','https://')) and not arg.startswith(('https://github.com/','https://api.github.com/')): raise ValueError()
        if command_args[:2]==['auth','status']:
            stage='broker_request'
            selection=Connection('private')
            selection.request('POST','/repositories','{}',{'Content-Type':'application/json'})
            reply=selection.getresponse()
            if reply.status!=200: raise ConnectionError()
            repositories=json.loads(reply.read(262144))['repositories']
            selection.close()
            if not repositories:
                sys.stderr.write('This sandbox has no repository authorization; launch with --repo owner/repo.\\n');sys.exit(1)
            sys.stdout.write('Managed GitHub authorization is scoped to: '+', '.join(repository(value) for value in repositories)+'\\n')
            sys.exit(0)
        if command_args and command_args[0]=='api':
            repo=api_repository(args[:command_index]+command_args[1:])
        else:
            repo=os.environ.get('GH_REPO','')
            for i,arg in enumerate(args):
                if arg in ('-R','--repo') and i+1<len(args): repo=args[i+1]
                if arg.startswith('--repo='): repo=arg.split('=',1)[1]
            if command_args[:1]==['repo'] and (len(command_args)<2 or command_args[1] not in ('clone','view','fork')): raise ValueError()
            positional=None
            rest=command_args[2:]
            values={'-R','--repo','--json','--jq','-q','--template','-t','--branch','-b','--remote-name','--upstream-remote-name','--body','--body-file','--title','--author','--assignee','--label','--search','--limit','-L','--head','--base','--state'}
            operands=[]
            i=0
            while i<len(rest):
                arg=rest[i]
                if arg=='--':
                    operands.extend(rest[i+1:]);break
                if arg in values:
                    if i+1>=len(rest): raise ValueError()
                    i+=2;continue
                if arg.startswith('-'): i+=1;continue
                operands.append(arg);i+=1
            if command_args[:1]==['repo'] and operands:
                positional=repository(operands[0])
            if command_args[:1] in (['pr'],['issue']):
                for arg in operands:
                    if arg.startswith('https://github.com/'):
                        match=re.fullmatch(r'https://github.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/(?:pull|issues)/[0-9]+/?',arg)
                        if not match: raise ValueError()
                        target=repository(match.group(1))
                        if positional and positional.lower()!=target.lower(): raise ValueError()
                        positional=target
            if positional:
                if repo and repository(repo).lower()!=positional.lower(): raise ValueError()
                repo=positional
            if not repo:
                result=subprocess.run([GIT_EXECUTABLE,'config','--get','remote.origin.url'],capture_output=True,text=True)
                if not result.returncode: repo=result.stdout
            if not repo:
                stage='broker_request'
                selection=Connection('private')
                selection.request('POST','/repositories','{}',{'Content-Type':'application/json'})
                reply=selection.getresponse()
                if reply.status!=200: raise ConnectionError()
                repositories=json.loads(reply.read(262144))['repositories']
                selection.close()
                if not repositories:
                    sys.stderr.write('This sandbox was launched without --repo; launch with an authorized repository.\\n');sys.exit(1)
                stage='repository_selection'
                raise ValueError()
            repo=repository(repo)
    else: raise ValueError()
    stage='broker_request'
    connection=Connection('private')
    connection.request('POST','/',json.dumps({'repository':repo,'operation':mode}),{'Content-Type':'application/json'})
    response=connection.getresponse()
    if response.status!=200:
        raw=response.read(1024)
        try: code=json.loads(raw).get('error','')
        except Exception: code=''
        allowed=${JSON.stringify(githubAcquisitionFailures)}
        if code in allowed: stage=code
        else: stage='broker_denied'
        raise ValueError()
    stage='broker_response'
    raw=response.read(16385)
    if len(raw)>16384: raise ValueError()
    token=json.loads(raw)['token']
    if not isinstance(token,str) or not token or any(ord(c)<33 or ord(c)>126 for c in token): raise ValueError()
    connection.close()
    local_secrets.add(token.encode())
    if mode=='git':
        sys.stdout.write('username=x-access-token\\npassword='+token+'\\n')
    else:
        env=dict(os.environ)
        env.pop('GH_TOKEN',None); env.pop('GITHUB_TOKEN',None)
        env['GH_TOKEN']=token; env['GITHUB_TOKEN']=token
        env['GH_HOST']='github.com'
        env.pop('GH_ENTERPRISE_TOKEN',None); env.pop('GITHUB_ENTERPRISE_TOKEN',None)
        execute(sys.argv[3],args,env)
except Exception as error:
    diagnostic(error,stage)
    sys.exit(1)
`;

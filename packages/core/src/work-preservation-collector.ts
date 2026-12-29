import { GOLDEN_REPO_DIR, GOLDEN_ROOT, MAX_REPOS } from "./golden-config.ts";

export const RECOVERY_LIMIT = 2 * 1024 * 1024;
export const PACKED_RECOVERY_LIMIT = 720 * 1024;

// Self-contained Bun program, executed inside the sandbox without Python or OpenSSL.
export const RECOVERY_BUN = String.raw`if [ -x /opt/armada/runtime-bun/bun ]; then
  armada_bun=/opt/armada/runtime-bun/bun
elif command -v bun >/dev/null 2>&1; then
  armada_bun=$(command -v bun)
else
  printf '{"status":"failed","reason":"missing_bun"}\n'; exit 0
fi`;

function collector(roots: string[] | null, publish: string, reportGitTimeoutOperation = false) {
  const failure = reportGitTimeoutOperation
    ? `const out={status:'failed',reason:error.reason||'collector_failed',workAtRisk};if(out.reason==='timeout'&&error.gitTimeoutOperation)out.gitTimeoutOperation=error.gitTimeoutOperation;console.log(JSON.stringify(out));`
    : `console.log(JSON.stringify({status:'failed',reason:error.reason||'collector_failed',workAtRisk}));`;
  return String.raw`
const fs=require('node:fs'), cp=require('node:child_process'), path=require('node:path'), crypto=require('node:crypto');
const LIMIT=${RECOVERY_LIMIT}, roots=${JSON.stringify(roots)};
let workAtRisk=false;
const views=new Map(),home=require('node:os').homedir();
const base={PATH:'/usr/local/bin:/usr/bin:/bin',HOME:home};
const env={...base,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1',GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1'};
function fail(reason,gitTimeoutOperation) { throw Object.assign(new Error(),gitTimeoutOperation?{reason,gitTimeoutOperation}:{reason}); }
function run(root,dir,op,args,unborn=false) {
  let gitEnv=env;
  if(dir) gitEnv={...env,GIT_DIR:dir,GIT_WORK_TREE:root};
  else if(args[0]==='config') gitEnv=base;
  const p=cp.spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-C',root,...args],
    {env:gitEnv,timeout:8000,maxBuffer:LIMIT,stdio:['ignore','pipe','ignore']});
  if(p.error?.code==='ENOBUFS'||p.stdout?.length>=LIMIT) fail('size_limit');
  if(p.error?.code==='ETIMEDOUT') fail('timeout',op);
  if(p.error) fail('collector_failed');
  if(unborn&&p.status===1&&!p.signal) return null;
  if(p.status!==0) fail(p.signal?'collector_signal':'collector_exit');
  return p.stdout;
}
function git(root,op,...args) {
  const dir=views.get(root);
  if(!dir) fail('collector_failed');
  return run(root,dir,op,args);
}
function head(root) {
  const h=run(root,null,'head',['rev-parse','--quiet','--verify','HEAD'],true)?.toString().trim()??null;
  if(h!==null&&!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(h)) fail('collector_failed');
  return h;
}
const links=['index','objects','refs','packed-refs','shallow','info'];
function metadata(root) {
  const marker=fs.lstatSync(path.join(root,'.git'));
  if(marker.isSymbolicLink()||fs.realpathSync(root)!==root||(roots&&!marker.isDirectory())) fail('collector_failed');
  const [top,dir,common,format,end]=run(root,null,'metadata',['rev-parse','--path-format=absolute','--show-toplevel',
    '--absolute-git-dir','--git-common-dir','--show-object-format']).toString().split('\n');
  if(top!==root||!path.isAbsolute(dir)||!path.isAbsolute(common)||!['sha1','sha256'].includes(format)||end!=='') fail('collector_failed');
  if(roots&&(dir!==root+'/.git'||dir!==common)) fail('collector_failed');
  if(fs.realpathSync(dir)!==dir||fs.realpathSync(common)!==common) fail('collector_failed');
  const sources=links.map(name=>path.join(name==='index'?dir:common,name));
  // Inspect directory entries without opening object contents or following links.
  const pending=[];
  for(const file of [...sources,dir+'/HEAD',common+'/config',dir+'/config.worktree']) {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(stat?.isDirectory()) pending.push(file);
    else if(stat&&!stat.isFile()) fail('collector_failed');
  }
  while(pending.length) {
    const folder=pending.pop(),handle=fs.opendirSync(folder);
    try {
      for(let entry;(entry=handle.readSync());) {
        if(folder===common+'/objects/info'&&['alternates','http-alternates'].includes(entry.name)) fail('collector_failed');
        if(entry.isDirectory()) pending.push(path.join(folder,entry.name));
        else if(!entry.isFile()) fail('collector_failed');
      }
    } finally { handle.closeSync(); }
  }
  return {sources,format};
}
function prepare(root) {
  const {sources,format}=metadata(root);
  // Check names across all scopes so a custom ignore file is never silently dropped.
  const keys=run(root,null,'config',['config','--includes','--name-only','--null','--list']).toString().split('\0');
  if(keys.some(k=>/^(filter\..+\.(clean|process)|core\.(excludesfile|attributesfile|sparsecheckout)|extensions\.(refstorage|partialclone)|remote\..+\.promisor)$/i.test(k))) fail('collector_failed');
  const h=head(root);
  // Never run worktree or pack operations with repository config, even if it changes after preflight.
  const view=fs.mkdtempSync('/tmp/armada-recovery-meta-');
  views.set(root,view);
  for(const source of sources) fs.symlinkSync(source,path.join(view,path.basename(source)));
  const mode={mode:0o600,flag:'wx'};
  fs.writeFileSync(view+'/HEAD',(h||'ref: refs/heads/armada-unborn-'+crypto.randomBytes(16).toString('hex'))+'\n',mode);
  if(format==='sha256') fs.writeFileSync(view+'/config','[core]\nrepositoryFormatVersion=1\n[extensions]\nobjectFormat=sha256\n',mode);
  return h;
}
function revisions(h) {
  return [...(h?['HEAD']:[]),'--branches','--tags','--not','--remotes'];
}
function unpublished(root,h) {
  return git(root,'rev_list','rev-list','--max-count=1',...revisions(h)).length>0;
}
const diff=['diff','--no-ext-diff','--no-textconv','--ignore-submodules=dirty','--binary'];
const patches=[['index.patch','index_diff',[...diff,'--cached']],['worktree.patch','worktree_diff',diff]];
function untracked(root) {
  const raw=git(root,'untracked','ls-files','--others','--exclude-standard','-z'), decoded=raw.toString();
  if(!Buffer.from(decoded).equals(raw)) fail('collector_failed');
  return decoded.split('\0').filter(Boolean);
}
function file(root,name) {
  if(path.isAbsolute(name)||name.split('/').includes('..')) fail('collector_failed');
  const source=path.join(root,name),stat=fs.lstatSync(source);
  if(fs.realpathSync(path.dirname(source))!==path.dirname(source)) fail('collector_failed');
  function unchanged(current) {
    if(['dev','ino','size','mode','mtimeMs','ctimeMs'].some(key=>stat[key]!==current[key])) fail('collector_failed');
  }
  if(stat.isSymbolicLink()) {
    const link=fs.readlinkSync(source,{encoding:'buffer'});
    unchanged(fs.lstatSync(source));
    return {mode:stat.mode,link,data:Buffer.alloc(0)};
  }
  if(!stat.isFile()) fail('collector_failed');
  if(stat.size>LIMIT) fail('size_limit');
  const fd=fs.openSync(source,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    unchanged(fs.fstatSync(fd));
    const b=Buffer.alloc(stat.size+1); let n=0,count;
    while(n<b.length&&(count=fs.readSync(fd,b,n,b.length-n,null))) n+=count;
    if(n>LIMIT) fail('size_limit');
    if(n!==stat.size) fail('collector_failed');
    unchanged(fs.fstatSync(fd));
    return {mode:stat.mode,data:b.subarray(0,n)};
  } finally { fs.closeSync(fd); }
}
function refHash(root) {
  return crypto.createHash('sha256').update(head(root)||'')
    .update(git(root,'for_each_ref','for-each-ref','--format=%(objectname) %(refname)','refs/heads','refs/tags','refs/remotes'));
}
function fingerprint(root,capture) {
  if(git(root,'unmerged','ls-files','--unmerged','-z').length) fail('collector_failed');
  const hash=refHash(root);
  let minimum=0;
  function record(name,data,mode,link) {
    minimum+=512+Math.ceil(data.length/512)*512;
    if(link?.length>100) minimum+=512+Math.ceil((link.length+1)/512)*512;
    if(minimum>LIMIT) fail('size_limit');
    capture?.push([name,data,mode,link]);
  }
  for(const [name,op,args] of patches) {
    const data=git(root,op,...args);
    hash.update(data);
    record(name,data);
  }
  for(const name of untracked(root)) {
    const f=file(root,name); hash.update(name+'\0'+f.mode+'\0').update(f.link===undefined?f.data:f.link);
    record('untracked/'+name,f.data,f.mode,f.link);
  }
  return hash.digest('hex');
}
try {
  if(cp.spawnSync('git',['--version'],{env,stdio:'ignore'}).error?.code==='ENOENT') fail('missing_git');
  const repos=[],clean=[],packed=[];
  const dirty=root=>git(root,'status','status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=dirty').length>0;
  function inspect(root) {
    const h=prepare(root);
    if(dirty(root)||unpublished(root,h)) { workAtRisk=true; repos.push([root,h]); }
    else clean.push([root,h,refHash(root).digest('hex')]);
    if(head(root)!==h) fail('collector_failed');
  }
  function verify() {
    for(const [root,before] of packed) {
      metadata(root);
      if(fingerprint(root)!==before) fail('collector_failed');
    }
    for(const [root,h,before] of clean) {
      metadata(root);
      if(dirty(root)||unpublished(root,h)||refHash(root).digest('hex')!==before) {
        workAtRisk=true;
        fail('collector_failed');
      }
    }
  }
  function walk(root) {
    const entries=fs.readdirSync(root,{withFileTypes:true});
    if(entries.some(e=>e.name==='.git')) inspect(root);
    for(const e of entries) if(e.isDirectory()&&!e.name.startsWith('.')&&e.name!=='node_modules') walk(path.join(root,e.name));
  }
  if(roots) for(const root of roots) inspect(root);
  else walk(home);
  if(!repos.length) { verify(); console.log(JSON.stringify({status:'clean'})); }
  else {
    const parts=[]; let size=0;
    function append(data) { size+=data.length; if(size>LIMIT) fail('size_limit'); parts.push(data); }
    function header(name,data,mode=0o600,type='0',link='') {
      const h=Buffer.alloc(512);
      h.write(name,0,100); h.write((mode&0o777).toString(8).padStart(7,'0')+'\0',100,8);
      h.write('0000000\0',108,8); h.write('0000000\0',116,8);
      h.write(data.length.toString(8).padStart(11,'0')+'\0',124,12);
      h.write('00000000000\0',136,12); h.fill(32,148,156);
      h.write(type,156,1); Buffer.from(link).copy(h,157,0,100); h.write('ustar\0',257,6); h.write('00',263,2);
      h.write(h.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148,8);
      append(h); append(data); if(data.length%512) append(Buffer.alloc(512-data.length%512));
    }
    function add(name,data,mode,link) {
      // GNU long-name records preserve long UTF-8 paths and symlink targets.
      if(Buffer.byteLength(name)>100) header('././@LongLink',Buffer.from(name+'\0'),0o600,'L');
      if(link!==undefined&&Buffer.byteLength(link)>100) header('././@LongLink',Buffer.concat([Buffer.from(link),Buffer.from([0])]),0o600,'K');
      header(name,data,mode,link===undefined?'0':'2',link);
    }
    const manifest=[];
    for(const [i,[root,h]] of repos.entries()) {
      const capture=[],before=fingerprint(root,capture),prefix='repo-'+i;
      if(head(root)!==h) fail('collector_failed');
      const bundle=unpublished(root,h);
      manifest.push({path:root,directory:prefix,head:h,bundle});
      if(bundle) add(prefix+'/commits.bundle',git(root,'bundle','bundle','create','-',...revisions(h)));
      for(const [name,data,mode,link] of capture) add(prefix+'/'+name,data,mode,link);
      packed.push([root,before]);
    }
    verify();
    const unchanged=roots&&clean.length?clean.map(([root])=>root):undefined;
    add('manifest.json',Buffer.from(JSON.stringify({version:2,repositories:manifest,unchanged}))); append(Buffer.alloc(1024));
    const archive=Buffer.concat(parts);
    ${publish}
  }
} catch(error) { ${failure} }
finally { for(const view of views.values()) fs.rmSync(view,{recursive:true,force:true}); }
`;
}

export function gitWorkCollector(directories: unknown) {
  if (
    !Array.isArray(directories) ||
    !directories.length ||
    directories.length > MAX_REPOS ||
    directories.some((dir) => typeof dir !== "string" || !GOLDEN_REPO_DIR.test(dir)) ||
    new Set(directories).size !== directories.length
  )
    throw Error("invalid_request");
  return collector(
    directories.map((dir) => `${GOLDEN_ROOT}/${dir}`),
    `
    const gzip=require('node:zlib').gzipSync(archive,{level:2});
    if(gzip.length>${PACKED_RECOVERY_LIMIT}) fail('size_limit');
    console.log(JSON.stringify({status:'preserved',bytes:archive.length,sha256:crypto.createHash('sha256').update(archive).digest('hex'),gzip:gzip.toString('base64')}));
  `,
  );
}

export const RECOVERY_COLLECTOR = collector(
  null,
  `
    const tmp='/tmp/armada-recovery-ARMADA_TOKEN';
    const password=crypto.randomBytes(32).toString('hex'),salt=crypto.randomBytes(8),derived=crypto.pbkdf2Sync(password,salt,10000,48,'sha256');
    const cipher=crypto.createCipheriv('aes-256-cbc',derived.subarray(0,32),derived.subarray(32));
    const sealed=Buffer.concat([Buffer.from('Salted__'),salt,cipher.update(archive),cipher.final()]);
    const key=crypto.publicEncrypt({key:'ARMADA_PUBLIC_KEY',oaepHash:'sha256',padding:crypto.constants.RSA_PKCS1_OAEP_PADDING},Buffer.from(password));
    fs.mkdirSync(tmp,{mode:0o700});
    const janitor=cp.spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').rmSync(process.argv[1],{recursive:true,force:true}),120000)",tmp],{detached:true,stdio:'ignore'});
    janitor.unref();
    fs.writeFileSync(tmp+'/recovery.tar',sealed,{mode:0o600});
    console.log(JSON.stringify({status:'preserved',bytes:sealed.length,sha256:crypto.createHash('sha256').update(sealed).digest('hex'),key:key.toString('base64')}));
`,
  true,
);

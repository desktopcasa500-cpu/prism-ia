import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pool } from '../db/pool.js';
import { buildProject } from './buildService.js';
import { zipWorkspace } from './artifactService.js';
import { syncWorkspaceToProject } from './workspaceSync.js';
import { Sandbox } from '@vercel/sandbox';

const MAX_FILES = 500;
const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 100_000_000;
const MAX_OUTPUT = 24_000;
const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 300_000;
const DOWNLOAD_TTL = 60 * 60 * 1000;
function downloadSecretValue() {
  return String(process.env.PRISM_BUILD_DOWNLOAD_SECRET || process.env.JWT_SECRET || '').trim();
}
const SAFE_EXECUTABLES = new Set(['node','nodejs','npm','npx','pnpm','yarn','bun','java','javac','jar','mvn','gradle','gradlew','python','python3','pip','pip3','ruby','go','rustc','cargo','tsc','eslint','prettier','git','zip','unzip']);
const BLOCKED = [/rm\s+-rf/i,/rmdir\b/i,/del\s+\/s\b/i,/format\b/i,/mkfs\b/i,/shutdown\b/i,/reboot\b/i,/diskpart\b/i,/chmod\s+777\b/i,/curl\s+[^\s]+\s*\|\s*(sh|bash)\b/i,/wget\s+[^\s]+\s*\|\s*(sh|bash)\b/i];
const SECRET_ENV = /(?:^|_)(?:API_KEY|SECRET|CLIENT_SECRET|AUTH_SECRET|WEBHOOK_SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ENCRYPTION_KEY|DATABASE(?:_URL)?|REDIS_URL|POSTGRES(?:_PRISMA)?_URL|CONNECTION_STRING|ACCESS_KEY|SERVICE_ROLE_KEY|ROLE_KEY|SIGNING_KEY|CREDENTIALS?)(?:$|_)|^PGPASSWORD$/i;
export function executionEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (SECRET_ENV.test(name)) delete env[name];
  return env;
}

function requiresSandboxRuntime() {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
}

function sandboxNetworkPolicy() {
  return 'deny-all';
}

function sandboxPackageNetworkPolicy() {
  return { allow: { 'registry.npmjs.org': [] } };
}

export function isSensitiveProjectPath(value) {
  const relative = String(value || '').replace(/\\/g, '/').toLowerCase();
  const basename = relative.split('/').pop() || '';
  if (['.env.example', '.env.sample', '.env.template'].includes(basename)) return false;
  return basename === '.env'
    || (basename.startsWith('.env.') && !basename.endsWith('.example'))
    || basename === '.npmrc'
    || basename === '.netrc'
    || basename === 'id_rsa'
    || basename === 'id_ed25519'
    || basename.endsWith('.pem')
    || basename.endsWith('.key')
    || basename.endsWith('.p12')
    || basename.endsWith('.pfx')
    || basename.endsWith('.jks')
    || basename === '.pypirc'
    || basename === '.envrc'
    || relative.split('/').some((part) => part === '.ssh' || part === '.aws' || part === '.gnupg')
    || relative === '.docker/config.json'
    || relative === '.config/gcloud/application_default_credentials.json';
}

async function createExecutionSandbox(files) {
  const sandbox = await Sandbox.create({
    resources: { vcpus: 1 },
    timeout: MAX_TIMEOUT,
    persistent: false,
    networkPolicy: sandboxNetworkPolicy(),
  });
  try {
    const sourceFiles = files
      .filter((file) => file.kind !== 'folder' && !isSensitiveProjectPath(file.path))
      .map((file) => ({
        path: path.posix.join('/vercel/sandbox', cleanPath(file.path)),
        content: Buffer.from(String(file.content || ''), 'utf8'),
      }));
    if (sourceFiles.length) await sandbox.writeFiles(sourceFiles);
    return sandbox;
  } catch (error) {
    await sandbox.stop().catch(() => {});
    throw error;
  }
}

function safeName(value,fallback='prism-project'){return String(value||fallback).replace(/[^a-z0-9._-]+/gi,'-').replace(/^-+|-+$/g,'')||fallback;}
export function cleanPath(value, { allowRoot = false } = {}) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (allowRoot && (!raw || raw === '.' || raw === './')) return '.';
  if (
    !raw
    || raw !== raw.trim()
    || /[\u0000-\u001f\u007f]/.test(raw)
    || raw.startsWith('/')
    || path.posix.isAbsolute(raw)
    || /^[a-zA-Z]:/.test(raw)
    || raw.split('/').some((segment) => !segment || segment !== segment.trim() || segment === '.' || segment === '..' || segment.includes('"') || segment.includes("'"))
  ) {
    throw Object.assign(new Error('Caminho de arquivo inválido.'), { code: 'INVALID_PROJECT_PATH' });
  }
  return raw;
}
function executableOf(command){const first=String(command||'').trim().match(/^["']?([^\s"']+)["']?/);return first?.[1]?.split(/[\\/]/).pop()?.toLowerCase()||'';}
export function validateCommand(command) {
  const value = String(command || '').trim();
  if (!value) throw Object.assign(new Error('Comando vazio.'), { code: 'COMMAND_REQUIRED' });
  if (value.length > 2000) throw Object.assign(new Error('Comando muito longo.'), { code: 'COMMAND_TOO_LONG' });
  if (BLOCKED.some((pattern) => pattern.test(value))) {
    throw Object.assign(new Error('Comando bloqueado pela política de segurança.'), { code: 'COMMAND_BLOCKED' });
  }
  const executableToken = value.match(/^["']?([^\s"']+)["']?/)?.[1] || '';
  if (/[\\/]/.test(executableToken)) {
    throw Object.assign(new Error('Executáveis por caminho absoluto ou relativo não são permitidos.'), { code: 'COMMAND_PATH_NOT_ALLOWED' });
  }
  const executable = executableOf(value);
  if (!SAFE_EXECUTABLES.has(executable)) {
    throw Object.assign(new Error(`Executável não permitido: ${executable || 'desconhecido'}.`), { code: 'COMMAND_NOT_ALLOWED' });
  }
  if (/[;&|`<>]/.test(value)) {
    throw Object.assign(new Error('Operadores de shell estão desabilitados.'), { code: 'SHELL_OPERATOR_BLOCKED' });
  }
  return value;
}
function splitCommand(command){const parts=[];let token='';let quote='';for(const char of String(command)){if(quote){if(char===quote)quote='';else token+=char;continue;}if(char==='"'||char==="'"){quote=char;continue;}if(/\s/.test(char)){if(token){parts.push(token);token='';}}else token+=char;}if(quote)throw Object.assign(new Error('Aspas não fechadas no comando.'),{code:'COMMAND_PARSE_ERROR'});if(token)parts.push(token);return parts;}
function signDownload(buildId,userId,expiresAt){const payload=`${buildId}.${userId}.${expiresAt}`;const secret=downloadSecretValue();if(!secret)throw Object.assign(new Error('Segredo de download de build não configurado.'),{code:'BUILD_DOWNLOAD_SECRET_MISSING',status:503});const sig=crypto.createHmac('sha256',secret).update(payload).digest('hex');return Buffer.from(`${payload}.${sig}`).toString('base64url');}

async function loadProject(projectId,userId){
  const project=await pool.query('SELECT id,name FROM projects WHERE id=$1 AND user_id=$2',[projectId,userId]);
  if(!project.rows.length)throw Object.assign(new Error('Projeto não encontrado.'),{code:'PROJECT_NOT_FOUND',status:404});
  const files=await pool.query("SELECT path,content,kind FROM project_files WHERE project_id=$1 AND user_id=$2 AND kind='file' ORDER BY path",[projectId,userId]);
  return {project:project.rows[0],files:files.rows};
}

async function writeFiles(root,files){
  if(!Array.isArray(files))throw Object.assign(new Error('Arquivos inválidos.'),{code:'FILES_INVALID'});
  if(files.length>MAX_FILES)throw Object.assign(new Error('O projeto excede o limite de arquivos.'),{code:'TOO_MANY_PROJECT_FILES'});
  let totalBytes = 0;
  for (const file of files) {
    const relative = cleanPath(file.path);
    const content = String(file.content || '');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw Object.assign(new Error(`O arquivo ${relative} é grande demais.`), { code: 'PROJECT_FILE_TOO_LARGE' });
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) throw Object.assign(new Error('O projeto excede o limite total de 100 MB.'), { code: 'PROJECT_TOO_LARGE' });
    const target = path.join(root, relative);
    if (!target.startsWith(root + path.sep)) throw Object.assign(new Error('Caminho fora do workspace.'), { code: 'INVALID_PROJECT_PATH' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
}

async function upsertProjectFile(workspace,filePath,content){
  const relative=cleanPath(filePath);
  if(isSensitiveProjectPath(relative))throw Object.assign(new Error('Arquivos de credenciais não podem ser lidos ou alterados pela IA.'),{code:'SENSITIVE_FILE_BLOCKED'});
  const value=String(content||'');
  if(Buffer.byteLength(value,'utf8')>MAX_FILE_BYTES)throw Object.assign(new Error('Arquivo grande demais.'),{code:'PROJECT_FILE_TOO_LARGE'});
  const target=path.join(workspace.root,relative);
  if(!target.startsWith(workspace.root+path.sep))throw Object.assign(new Error('Caminho fora do workspace.'),{code:'INVALID_PROJECT_PATH'});
  const existed=workspace.files.some((file)=>file.path===relative);
  await fs.mkdir(path.dirname(target),{recursive:true});
  await fs.writeFile(target,value,'utf8');
  if(workspace.sandbox)await workspace.sandbox.writeFiles([{path:path.posix.join('/vercel/sandbox',relative),content:Buffer.from(value,'utf8')}]);
  await pool.query(`INSERT INTO project_files(project_id,user_id,path,content,kind,updated_at) VALUES($1,$2,$3,$4,'file',now()) ON CONFLICT(project_id,path) DO UPDATE SET content=EXCLUDED.content,kind='file',updated_at=now()`,[workspace.projectId,workspace.userId,relative,value]);
  workspace.files=[...workspace.files.filter((file)=>file.path!==relative),{path:relative,content:value,kind:'file'}].sort((a,b)=>a.path.localeCompare(b.path));
  return{path:relative,bytes:Buffer.byteLength(value,'utf8'),created:!existed};
}

async function readProjectFile(workspace,filePath){
  const relative=cleanPath(filePath);
  if(isSensitiveProjectPath(relative))throw Object.assign(new Error('Arquivos de credenciais não podem ser lidos pela IA.'),{code:'SENSITIVE_FILE_BLOCKED',status:403});
  const found=workspace.files.find((file)=>file.path===relative);
  if(found)return{path:relative,content:String(found.content||'')};
  const row=await pool.query('SELECT path,content FROM project_files WHERE project_id=$1 AND user_id=$2 AND path=$3',[workspace.projectId,workspace.userId,relative]);
  if(!row.rows.length)throw Object.assign(new Error('Arquivo não encontrado.'),{code:'FILE_NOT_FOUND',status:404});
  return row.rows[0];
}

async function listProjectFiles(workspace){
  return workspace.files
    .filter((file)=>!isSensitiveProjectPath(file.path))
    .map((file)=>({path:file.path,bytes:Buffer.byteLength(String(file.content||''),'utf8'),kind:file.kind||'file'}));
}

async function syncSandboxToWorkspace(workspace) {
  if (!workspace?.sandbox) return { synced: 0, removed: 0 };

  const listing = await workspace.sandbox.runCommand({
    cmd: 'find',
    args: [
      '.', '-type', 'f',
      '-not', '-path', './node_modules/*',
      '-not', '-path', './.git/*',
      '-not', '-path', './.prism-classes/*',
      '-not', '-path', './.prism-build-*/*',
      '-print0',
    ],
    cwd: '/vercel/sandbox',
  });
  const listingText = String(await listing.stdout());
  if (listing.exitCode !== 0) {
    throw Object.assign(new Error('Não foi possível listar os arquivos gerados no ambiente isolado.'), { code: 'WORKSPACE_SYNC_FAILED', status: 422 });
  }

  const remotePaths = [...new Set(listingText.split('\0')
    .map((entry) => entry.replace(/^\.\//, ''))
    .filter(Boolean)
    .map((entry) => cleanPath(entry))
    .filter((entry) => !isSensitiveProjectPath(entry)))];

  if (remotePaths.length > MAX_FILES) {
    throw Object.assign(new Error('O workspace excedeu o limite de arquivos; a sincronização foi interrompida.'), { code: 'TOO_MANY_PROJECT_FILES', status: 422 });
  }

  const files = [];
  let totalBytes = 0;
  for (const relative of remotePaths) {
    const buffer = await workspace.sandbox.readFileToBuffer({ path: path.posix.join('/vercel/sandbox', relative) });
    if (!buffer) continue;
    if (buffer.byteLength > MAX_FILE_BYTES) {
      throw Object.assign(new Error(`O arquivo ${relative} excede o limite de 2 MB; a sincronização foi interrompida.`), { code: 'WORKSPACE_SYNC_INCOMPLETE', status: 422 });
    }
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw Object.assign(new Error('O workspace excedeu o limite total de sincronização.'), { code: 'PROJECT_TOO_LARGE', status: 422 });
    }
    const content = buffer.toString('utf8');
    const target = path.join(workspace.root, relative);
    if (!target.startsWith(workspace.root + path.sep)) {
      throw Object.assign(new Error('Caminho de arquivo inválido no ambiente isolado.'), { code: 'INVALID_PROJECT_PATH', status: 422 });
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    files.push({ path: relative, content, kind: 'file' });
  }

  const preserved = workspace.files.filter((file) => isSensitiveProjectPath(file.path));
  const remoteSet = new Set([...remotePaths, ...preserved.map((file) => file.path)]);
  let removed = 0;
  for (const file of workspace.files) {
    if (remoteSet.has(file.path) || file.kind === 'folder') continue;
    const target = path.join(workspace.root, file.path);
    if (!target.startsWith(workspace.root + path.sep)) continue;
    await fs.rm(target, { force: true }).catch(() => {});
    removed += 1;
  }

  workspace.files = [...files, ...preserved]
    .sort((a, b) => a.path.localeCompare(b.path));
  return { synced: files.length, removed };
}

async function syncWorkspaceChanges(workspace) {
  const isolated = await syncSandboxToWorkspace(workspace);
  const persisted = await syncWorkspaceToProject(workspace);
  return { ...persisted, isolated };
}

async function ensureExecutionSandbox(workspace) {
  if (!workspace?.root || !Array.isArray(workspace.files)) {
    throw Object.assign(new Error('Nenhum workspace de projeto está selecionado.'), { code: 'WORKSPACE_REQUIRED' });
  }
  if (workspace.sandbox) return workspace.sandbox;
  if (workspace.sandboxPromise) return workspace.sandboxPromise;
  if (!requiresSandboxRuntime()) return null;

  workspace.sandboxPromise = (async () => {
    try {
      workspace.sandbox = await createExecutionSandbox(workspace.files);
      workspace.sandboxError = null;
      return workspace.sandbox;
    } catch (error) {
      workspace.sandboxError = error;
      console.error('Prism isolated workspace unavailable:', {
        code: error?.code || 'SANDBOX_UNAVAILABLE',
        message: String(error?.message || 'Sandbox indisponível').slice(0, 300),
      });
      throw Object.assign(
        new Error('Execução bloqueada: o ambiente isolado não está disponível.'),
        { code: 'AGENT_SANDBOX_REQUIRED', status: 503 },
      );
    } finally {
      workspace.sandboxPromise = null;
    }
  })();
  return workspace.sandboxPromise;
}

export async function createAgentWorkspace({ projectId, userId } = {}) {
  if (!projectId || !userId) return null;
  const loaded = await loadProject(projectId, userId);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `prism-agent-${crypto.randomUUID()}-`));
  await writeFiles(root, loaded.files);

  const workspace = {
    root,
    sandbox: null,
    sandboxPromise: null,
    projectId,
    userId,
    project: loaded.project,
    files: loaded.files,
    readFile: (filePath) => readProjectFile(workspace, filePath),
    async cleanup() {
      await workspace.sandbox?.stop().catch(() => {});
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
  return workspace;
}

export async function runWorkspaceCommand({ workspace, command, cwd = '.', timeoutMs = DEFAULT_TIMEOUT, onOutput, signal } = {}) {
  if (!workspace?.root) throw Object.assign(new Error('Nenhum workspace de projeto está selecionado.'), { code: 'WORKSPACE_REQUIRED' });
  if (signal?.aborted) throw Object.assign(new Error('Execução cancelada.'), { code: 'REQUEST_ABORTED' });

  const safeCommand = validateCommand(command);
  const parts = splitCommand(safeCommand);
  const executable = parts.shift();
  const requestedCwd = cleanPath(cwd || '.', { allowRoot: true });
  const workDir = path.resolve(workspace.root, requestedCwd);
  if (workDir !== workspace.root && !workDir.startsWith(workspace.root + path.sep)) {
    throw Object.assign(new Error('Diretório fora do workspace.'), { code: 'INVALID_WORKSPACE_CWD' });
  }
  if (!workspace.sandbox) await fs.access(workDir);
  const limit = Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT, 5000), MAX_TIMEOUT);

  if (requiresSandboxRuntime() && !workspace.sandbox) {
    throw Object.assign(
      new Error('Execução bloqueada: o ambiente isolado não está disponível.'),
      { code: 'AGENT_SANDBOX_REQUIRED', status: 503 },
    );
  }

  if (workspace.sandbox) {
    let timer = null;
    let abortListener = null;
    const stopSandbox = () => workspace.sandbox.stop().catch(() => {});
    try {
      const commandPromise = workspace.sandbox.runCommand({
        cmd: executable,
        args: parts,
        cwd: requestedCwd === '.' ? '/vercel/sandbox' : path.posix.join('/vercel/sandbox', requestedCwd),
        timeoutMs: limit,
        signal,
      });
      const interruption = new Promise((_, reject) => {
        timer = setTimeout(() => {
          stopSandbox();
          reject(Object.assign(new Error('O comando excedeu o tempo máximo.'), { code: 'COMMAND_TIMEOUT' }));
        }, limit + 1000);
        abortListener = () => {
          stopSandbox();
          reject(Object.assign(new Error('Execução cancelada.'), { code: 'REQUEST_ABORTED' }));
        };
        signal?.addEventListener('abort', abortListener, { once: true });
      });
      const result = await Promise.race([commandPromise, interruption]);
      const stdout = String(await result.stdout()).slice(-MAX_OUTPUT);
      const stderr = String(await result.stderr()).slice(-MAX_OUTPUT);
      if (result.exitCode !== 0) {
        throw Object.assign(
          new Error(String(stderr || stdout || `Processo finalizado com código ${result.exitCode}`).slice(-MAX_OUTPUT)),
          { code: 'COMMAND_FAILED', exitCode: result.exitCode },
        );
      }
      if (stdout) onOutput?.({ stream: 'stdout', text: stdout.slice(-4000) });
      if (stderr) onOutput?.({ stream: 'stderr', text: stderr.slice(-4000) });
      return { ok: true, command: safeCommand, cwd: requestedCwd, exitCode: 0, stdout, stderr, isolated: true };
    } finally {
      if (timer) clearTimeout(timer);
      if (abortListener) signal?.removeEventListener('abort', abortListener);
    }
  }

  return new Promise((resolve,reject)=>{const child=spawn(executable,parts,{cwd:workDir,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe'],env:executionEnv()});let stdout='';let stderr='';let settled=false;const emit=(stream,chunk)=>{const text=String(chunk||'');if(stream==='stdout')stdout=`${stdout}${text}`.slice(-MAX_OUTPUT);else stderr=`${stderr}${text}`.slice(-MAX_OUTPUT);onOutput?.({stream,text:text.slice(-4000)});};let timer=null;const abort=()=>{child.kill('SIGKILL');finish(reject,Object.assign(new Error('Execução cancelada.'),{code:'REQUEST_ABORTED'}));};const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);fn(value);};timer=setTimeout(()=>{child.kill('SIGKILL');finish(reject,Object.assign(new Error('O comando excedeu o tempo máximo.'),{code:'COMMAND_TIMEOUT'}));},limit);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();child.stdout.on('data',(chunk)=>emit('stdout',chunk));child.stderr.on('data',(chunk)=>emit('stderr',chunk));child.on('error',(error)=>finish(reject,error));child.on('close',(code,signal)=>{if(code!==0)return finish(reject,Object.assign(new Error(String(stderr||stdout||`Processo finalizado com código ${code}`).slice(-MAX_OUTPUT)),{code:'COMMAND_FAILED',exitCode:code,signal}));finish(resolve,{ok:true,command:safeCommand,cwd:requestedCwd,exitCode:0,stdout,stderr});});});
}

async function verifyJava(workspace,signal){const javaFiles=workspace.files.filter((file)=>/\.java$/i.test(file.path)&&!isSensitiveProjectPath(file.path));if(!javaFiles.length)return null;if(workspace.sandbox){const directory=await workspace.sandbox.runCommand({cmd:'mkdir',args:['-p','.prism-classes'],cwd:'/vercel/sandbox'});if(directory.exitCode!==0)throw new Error('Não foi possível preparar o diretório de compilação Java.');}else{await fs.mkdir(path.join(workspace.root,'.prism-classes'),{recursive:true});}const result=await runWorkspaceCommand({workspace,command:`javac -d .prism-classes ${javaFiles.map((file)=>`"${file.path}"`).join(' ')}`,timeoutMs:240000,signal});return{kind:'java',ok:true,files:javaFiles.length,output:result};}
async function verifyJs(workspace,signal){const jsFiles=workspace.files.filter((file)=>/\.(?:js|mjs|cjs)$/i.test(file.path)&&!isSensitiveProjectPath(file.path));if(!jsFiles.length)return null;for(const file of jsFiles)await runWorkspaceCommand({workspace,command:`node --check "${file.path}"`,timeoutMs:60000,signal});return{kind:'javascript',ok:true,files:jsFiles.length};}

export async function verifyWorkspace({workspace,command,signal}={}){
  if(command)return runWorkspaceCommand({workspace,command,timeoutMs:180000,signal});
  const checks=[];const js=await verifyJs(workspace,signal);if(js)checks.push(js);const java=await verifyJava(workspace,signal);if(java)checks.push(java);return{ok:checks.every((check)=>check.ok),checks};
}

async function buildJavaScriptWorkspace(workspace,signal){
  const packageFile=workspace.files.find((file)=>file.path==='package.json');
  if(!packageFile){
    const details=await verifyWorkspace({workspace,signal});
    return {ok:details.ok,type:'verification',target:'js',details};
  }
  let packageJson={};
  try{packageJson=JSON.parse(String(packageFile.content||''));}catch(error){throw Object.assign(new Error('package.json inválido: '+error.message),{code:'PACKAGE_JSON_INVALID'});}
  if(!packageJson?.scripts?.build)return{ok:true,type:'verification',target:'js',details:await verifyWorkspace({workspace,signal})};
  const hasNodeModules = workspace.sandbox
    ? Boolean(workspace.sandboxHasNodeModules)
    : await fs.access(path.join(workspace.root, 'node_modules')).then(() => true).catch(() => false);
  const hasDependencies = Object.keys(packageJson.dependencies || {}).length
    + Object.keys(packageJson.devDependencies || {}).length
    + Object.keys(packageJson.optionalDependencies || {}).length > 0;
  if (!hasNodeModules && hasDependencies) {
    const hasLockfile = workspace.files.some((file) => ['package-lock.json', 'npm-shrinkwrap.json'].includes(file.path));
    const installer = hasLockfile
      ? 'npm ci --ignore-scripts --no-audit --no-fund'
      : 'npm install --ignore-scripts --no-audit --no-fund';

    if (workspace.sandbox) {
      if (process.env.PRISM_SANDBOX_NETWORK !== 'packages') {
        throw Object.assign(
          new Error('Para instalar dependências neste build, habilite temporariamente PRISM_SANDBOX_NETWORK=packages. O restante da execução continuará sem acesso à rede.'),
          { code: 'SANDBOX_PACKAGE_NETWORK_REQUIRED', status: 503 },
        );
      }
      await workspace.sandbox.update({ networkPolicy: sandboxPackageNetworkPolicy() });
      try {
        await runWorkspaceCommand({ workspace, command: installer, timeoutMs: MAX_TIMEOUT, signal });
        workspace.sandboxHasNodeModules = true;
      } finally {
        await workspace.sandbox.update({ networkPolicy: 'deny-all' }).catch(() => {});
      }
    } else {
      await runWorkspaceCommand({ workspace, command: installer, timeoutMs: MAX_TIMEOUT, signal });
    }
  }
  const build=await runWorkspaceCommand({workspace,command:'npm run build',timeoutMs:MAX_TIMEOUT,signal});
  const verification=await verifyWorkspace({workspace,signal});
  return{ok:true,type:'build',target:'js',details:{build,verification}};
}

export async function buildWorkspace({workspace,target,signal}){
  if(!workspace?.files?.length)throw Object.assign(new Error('Nenhum arquivo disponível para build.'),{code:'WORKSPACE_REQUIRED'});const allowed=new Set(['jar','win32-x64','zip','js']);if(!allowed.has(target))throw Object.assign(new Error('Destino de build não suportado.'),{code:'TARGET_UNSUPPORTED'});
  if (target === 'js') return buildJavaScriptWorkspace(workspace, signal);
  if (target === 'zip') return zipWorkspace(workspace);
  if (requiresSandboxRuntime()) {
    throw Object.assign(
      new Error('Este formato de compilação ainda não está habilitado na produção. Os builds Java/Windows precisam ser migrados para o executor isolado.'),
      { code: 'ISOLATED_BUILD_REQUIRED', status: 503 },
    );
  }
  const build=await buildProject({projectName:workspace.project.name,files:workspace.files,target});const expiresAt=Date.now()+DOWNLOAD_TTL;await pool.query("INSERT INTO builds(id,user_id,project_id,platform,filename,status,output_path,expires_at) VALUES($1,$2,$3,$4,$5,'completed',$6,to_timestamp($7/1000.0))",[build.buildId,workspace.userId,workspace.projectId,target,build.filename,build.outputPath,expiresAt]);return{ok:true,type:'build',buildId:build.buildId,filename:build.filename,size:build.size,expiresAt:new Date(expiresAt).toISOString(),downloadPath:`/api/builds/${build.buildId}/download?token=${encodeURIComponent(signDownload(build.buildId,workspace.userId,expiresAt))}`,details:build.details};
}

const BASE_AGENT_TOOLS = [
  {modelName:'prism_read_file',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'read_file',kind:'native',description:'Lê um arquivo do projeto atual.',inputSchema:{type:'object',properties:{path:{type:'string'}},required:['path']}},
  {modelName:'prism_write_file',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'write_file',kind:'native',description:'Cria ou substitui um arquivo do projeto e persiste a alteração no workspace.',inputSchema:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}},
  {modelName:'prism_list_files',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'list_files',kind:'native',description:'Lista os arquivos do projeto atual.',inputSchema:{type:'object',properties:{}}},
];

const EXECUTION_AGENT_TOOLS = [
  {modelName:'prism_exec',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'execute_command',kind:'native',description:'Executa um comando de desenvolvimento dentro de um worker isolado.',inputSchema:{type:'object',properties:{command:{type:'string'},cwd:{type:'string'},timeoutMs:{type:'integer'}},required:['command']}},
  {modelName:'prism_build',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'build_project',kind:'native',description:'Compila, valida ou empacota o projeto; builds JavaScript executam em ambiente isolado.',inputSchema:{type:'object',properties:{target:{type:'string',enum:['jar','js','win32-x64','zip']}},required:['target']}},
  {modelName:'prism_verify',serverId:'prism-agent',serverName:'Prism Agent Runtime',toolName:'verify_project',kind:'native',description:'Executa verificações apropriadas ao projeto em um ambiente isolado.',inputSchema:{type:'object',properties:{command:{type:'string'}}}},
];

export function agentToolDefinitions({ workspaceAvailable = true } = {}) {
  if (!workspaceAvailable) return [];
  const executionTools = EXECUTION_AGENT_TOOLS.map((tool) => {
    if (tool.modelName !== 'prism_build' || !requiresSandboxRuntime()) return tool;
    return {
      ...tool,
      description: 'Compila projetos JavaScript em ambiente isolado ou exporta o projeto em ZIP. Builds Java/Windows aguardam o worker dedicado.',
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          target: { type: 'string', enum: ['js', 'zip'] },
        },
      },
    };
  });
  return [...BASE_AGENT_TOOLS, ...executionTools];
}

export async function executeAgentTool(tool,args,workspace,execution=null){
  const executionTool = new Set(['prism_exec','prism_build','prism_verify']);
  const requiresSandbox = tool === 'prism_exec'
    || tool === 'prism_verify'
    || (tool === 'prism_build' && String(args?.target || '') === 'js');
  if (requiresSandboxRuntime() && executionTool.has(tool) && requiresSandbox) {
    await ensureExecutionSandbox(workspace);
  }

  if(tool==='prism_read_file')return readProjectFile(workspace,args.path);
  if(tool==='prism_write_file')return upsertProjectFile(workspace,args.path,args.content);
  if(tool==='prism_list_files')return listProjectFiles(workspace);
  if(tool==='prism_verify'){
    try{return {...await verifyWorkspace({workspace,command:args.command,signal:execution?.signal}),workspaceSync:await syncWorkspaceChanges(workspace)}}
    catch(error){await syncWorkspaceChanges(workspace).catch(()=>{});throw error;}
  }
  if(tool==='prism_exec'){
    try{return {...await runWorkspaceCommand({workspace,command:args.command,cwd:args.cwd||'.',timeoutMs:args.timeoutMs,signal:execution?.signal,onOutput:(chunk)=>execution?.onProgress?.({type:'command_output',timestamp:Date.now(),stream:chunk.stream,text:String(chunk.text||'').slice(-4000)})}),workspaceSync:await syncWorkspaceChanges(workspace)}}
    catch(error){await syncWorkspaceChanges(workspace).catch(()=>{});throw error;}
  }
  if(tool==='prism_build'){
    try{return {...await buildWorkspace({workspace,target:String(args.target||''),signal:execution?.signal}),workspaceSync:await syncWorkspaceChanges(workspace)}}
    catch(error){await syncWorkspaceChanges(workspace).catch(()=>{});throw error;}
  }
  throw Object.assign(new Error('Ferramenta do runtime não encontrada.'),{code:'AGENT_TOOL_NOT_FOUND'});
}

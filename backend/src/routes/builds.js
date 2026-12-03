import { Router } from 'express';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { buildProject } from '../services/buildService.js';
import { zipWorkspace } from '../services/artifactService.js';
import { releaseUsage, recordTokens, reserveUsage } from '../services/usage.js';

const router = Router();
function downloadSecretValue() {
  return String(process.env.PRISM_BUILD_DOWNLOAD_SECRET || process.env.JWT_SECRET || '').trim();
}
const buildCache = new Map();
const BUILD_TTL_MS = 60 * 60 * 1000;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 100_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID.test(value);
function isSensitiveBuildPath(value) {
  const relative = String(value || '').split('\\').join('/').toLowerCase();
  const basename = relative.split('/').pop() || '';
  if (['.env.example', '.env.sample', '.env.template'].includes(basename)) return false;
  return basename === '.env'
    || basename === '.envrc'
    || (basename.startsWith('.env.') && !basename.endsWith('.example'))
    || ['.npmrc', '.netrc', '.pypirc', 'id_rsa', 'id_ed25519'].includes(basename)
    || ['.pem', '.key', '.p12', '.pfx', '.jks'].some((ext) => basename.endsWith(ext))
    || relative.split('/').some((part) => ['.ssh', '.aws', '.gnupg'].includes(part))
    || ['.docker/config.json', '.config/gcloud/application_default_credentials.json'].includes(relative);
}

function signDownload(buildId, userId, expiresAt) {
  const payload = `${buildId}.${userId}.${expiresAt}`;
  const secret = downloadSecretValue();
  if (!secret) throw Object.assign(new Error('Segredo de download de build não configurado.'), { code: 'BUILD_DOWNLOAD_SECRET_MISSING', status: 503 });
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return Buffer.from(`${payload}.${sig}`).toString('base64url');
}
function verifyDownload(token, buildId) {
  try {
    const secret = downloadSecretValue();
    if (!secret) return null;
    const value = Buffer.from(String(token || ''), 'base64url').toString('utf8');
    const [id, userId, expiresAt, sig] = value.split('.');
    if (id !== buildId || !userId || !sig || Number(expiresAt) <= Date.now()) return null;
    const payload = `${id}.${userId}.${expiresAt}`;
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    const left = Buffer.from(sig); const right = Buffer.from(expected);
    if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
    return userId;
  } catch { return null; }
}
async function loadProject(projectId, userId) {
  const project = await pool.query('SELECT id,name FROM projects WHERE id=$1 AND user_id=$2', [projectId, userId]);
  if (!project.rows.length) throw Object.assign(new Error('Projeto não encontrado.'), { code: 'PROJECT_NOT_FOUND', status: 404 });
  const files = await pool.query("SELECT path,content,kind FROM project_files WHERE project_id=$1 AND user_id=$2 AND kind='file' ORDER BY path", [projectId, userId]);
  const safeFiles = files.rows.filter((file) => !isSensitiveBuildPath(file.path));
  if (!safeFiles.length) throw Object.assign(new Error('O projeto não possui arquivos compiláveis.'), { code: 'NO_PROJECT_FILES', status: 422 });
  return { project: project.rows[0], files: safeFiles };
}
function targetOf(value) {
  const target = String(value || '').trim().toLowerCase();
  if (target === 'jar' || target === 'java' || target === 'java-jar') return 'jar';
  if (target === 'zip' || target === 'archive') return 'zip';
  if (target === 'win32-x64' || target === 'windows' || target === 'exe' || target === 'win') return 'win32-x64';
  return '';
}
function cleanup() { const now = Date.now(); for (const [id, item] of buildCache) if (item.expiresAt <= now) { fs.rm(item.tempDir, { recursive: true, force: true }).catch(() => {}); buildCache.delete(id); } }
setInterval(cleanup, 60_000).unref();

router.get('/:id/download', async (req, res) => {
  try {
    const userId = verifyDownload(req.query?.token, req.params.id);
    if (!userId) return res.status(401).json({ error: 'Token de download inválido ou expirado.', code: 'BUILD_DOWNLOAD_UNAUTHORIZED' });
    const row = await pool.query('SELECT filename,output_path,status,expires_at FROM builds WHERE id=$1 AND user_id=$2', [req.params.id, userId]);
    if (!row.rows.length) return res.status(404).json({ error: 'Build não encontrado.', code: 'BUILD_NOT_FOUND' });
    if (row.rows[0].status !== 'completed') return res.status(409).json({ error: 'Este build não foi concluído.', code: 'BUILD_NOT_READY' });
    if (new Date(row.rows[0].expires_at).getTime() <= Date.now()) return res.status(410).json({ error: 'O download expirou. Gere novamente.', code: 'BUILD_EXPIRED' });
    const cached = buildCache.get(req.params.id);
    const filePath = cached?.outputPath || row.rows[0].output_path;
    await fs.access(filePath);
    return res.download(filePath, row.rows[0].filename);
  } catch (error) { return res.status(404).json({ error: error?.message || 'Arquivo não encontrado.', code: 'BUILD_FILE_NOT_FOUND' }); }
});

router.use(requireAuth);

router.post('/', async (req, res) => {
  let build = null;
  let reservation = null;
  let zipRoot = null;
  const target = targetOf(req.body?.target);
  const projectId = String(req.body?.projectId || '').trim();
  if (!projectId) return res.status(400).json({ error: 'Projeto não informado.', code: 'PROJECT_REQUIRED' });
  if (!isUuid(projectId)) return res.status(400).json({ error: 'Identificador de projeto inválido.', code: 'INVALID_PROJECT_ID' });
  if (!target) return res.status(400).json({ error: 'Destino de compilação não suportado. Use "jar", "zip" ou "win32-x64".', code: 'TARGET_UNSUPPORTED' });
  try {
    if ((process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') && target !== 'zip') {
      throw Object.assign(
        new Error('Este formato precisa de um executor isolado. No momento, a produção permite exportar ZIP; builds Java/Windows serão habilitados quando o worker dedicado estiver pronto.'),
        { code: 'ISOLATED_BUILD_REQUIRED', status: 503 },
      );
    }
    reservation = await reserveUsage(req.userId, `build:${target}`);
    if (!reservation.ok) return res.status(reservation.status || 429).json({ error: 'O limite de uso desta janela foi atingido.', code: reservation.code, usage: reservation.usage });
    const { project, files } = await loadProject(projectId, req.userId);
    if (target === 'zip') {
      if (files.length > MAX_FILES) throw Object.assign(new Error('O projeto excede o limite de arquivos para ZIP.'), { code: 'TOO_MANY_PROJECT_FILES' });
      let totalBytes = 0;
      zipRoot = await fs.mkdtemp(path.join(os.tmpdir(), `prism-project-${crypto.randomUUID()}-`));
      for (const file of files) {
        const absolute = path.join(zipRoot, file.path);
        if (!absolute.startsWith(zipRoot + path.sep)) throw Object.assign(new Error('Caminho de arquivo inválido.'), { code: 'INVALID_PROJECT_PATH' });
        const content = String(file.content || '');
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > MAX_FILE_BYTES) throw Object.assign(new Error(`O arquivo ${file.path} é grande demais para ZIP.`), { code: 'PROJECT_FILE_TOO_LARGE' });
        totalBytes += bytes;
        if (totalBytes > MAX_TOTAL_BYTES) throw Object.assign(new Error('O projeto excede o limite total de 100 MB para ZIP.'), { code: 'ARCHIVE_TOO_LARGE' });
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content, 'utf8');
      }
      const workspace = { root: zipRoot, projectId, userId: req.userId, project, files, cleanup: async () => {} };
      const result = await zipWorkspace(workspace);
      await recordTokens(reservation.reservationId, 'build', 0);
      reservation = null;
      await fs.rm(zipRoot, { recursive: true, force: true }).catch(() => {});
      zipRoot = null;
      return res.json(result);
    }
    build = await buildProject({ projectName: project.name, files, target });
    const expiresAt = Date.now() + BUILD_TTL_MS;
    const token = signDownload(build.buildId, req.userId, expiresAt);
    buildCache.set(build.buildId, { userId: req.userId, projectId, tempDir: build.tempDir, outputPath: build.outputPath, filename: build.filename, expiresAt });
    await pool.query("INSERT INTO builds(id,user_id,project_id,platform,filename,status,output_path,expires_at) VALUES($1,$2,$3,$4,$5,'completed',$6,to_timestamp($7/1000.0))", [build.buildId, req.userId, projectId, target, build.filename, build.outputPath, expiresAt]);
    await recordTokens(reservation.reservationId, 'build', 0);
    reservation = null;
    return res.json({ ok: true, buildId: build.buildId, target, filename: build.filename, size: build.size, expiresAt: new Date(expiresAt).toISOString(), downloadPath: `/api/builds/${build.buildId}/download?token=${encodeURIComponent(token)}`, details: build.details });
  } catch (error) {
    if (reservation?.reservationId) await releaseUsage(reservation.reservationId).catch(() => {});
    if (build?.tempDir) await fs.rm(build.tempDir, { recursive: true, force: true }).catch(() => {});
    if (zipRoot) await fs.rm(zipRoot, { recursive: true, force: true }).catch(() => {});
    const code = error?.code || 'BUILD_FAILED';
    const status = Number.isInteger(error?.status) ? error.status : code === 'BUILD_TIMEOUT' ? 504 : 422;
    try { await pool.query("INSERT INTO builds(user_id,project_id,platform,filename,status,error_message) VALUES($1,$2,$3,$4,'failed',$5)", [req.userId, projectId, target, target === 'jar' ? 'prism-app.jar' : target === 'zip' ? 'prism-app.zip' : 'prism-app.exe', String(error?.message || code).slice(0, 1000)]); } catch {}
    return res.status(status).json({ error: error?.message || 'Não foi possível criar o artefato.', code });
  }
});

export default router;

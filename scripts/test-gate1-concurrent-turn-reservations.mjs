import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const READY_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 20_000;
const CHILD_STOP_TIMEOUT_MS = 2_000;
const INSPECT_TIMEOUT_MS = 10_000;

const HARNESS_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const APPLICATION_ROOT = path.resolve(HARNESS_DIRECTORY, '..');
const EXPECTED_PROJECT_DIRECTORY = 'uqabai-real-estate-agent-dbtest';
const EXPECTED_PROJECT_ID = 'uqabai-agency-dbtest';
const EXPECTED_STACK_NAME = 'migration-test';
const EXPECTED_STACK_ID =
  '419a45aacbac34eea3927fcdcbe1e496b210e23d6dfb73e3bcebd919f20c07c5';
const EXPECTED_DATABASE_INSTANCE_ID = '1d7a67f3-c00d-412d-9b00-8008efe5d6d5';
const EXPECTED_COMPOSE_PROJECT =
  'supabase-uqabai-real-estate-agent-dbtest-migratio-419a45aacbac';
const EXPECTED_DATABASE_IMAGE =
  'ghcr.io/supabase/cli/postgres:17.11.0.018-r0@sha256:4f5cf9d03718b200df8c8e4735081eaa55a74d11dca848f5c8283203921e5751';

function normalizeWindowsPath(value) {
  return path.win32.resolve(value).replaceAll('/', '\\').toLowerCase();
}

function describeProcessError(label, details) {
  const parts = [`${label} failed`];
  if (details.code !== undefined && details.code !== null) parts.push(`exit code ${details.code}`);
  if (details.signal) parts.push(`signal ${details.signal}`);
  if (details.stderr?.trim()) parts.push(`stderr: ${details.stderr.trim()}`);
  if (details.stdout?.trim()) parts.push(`stdout: ${details.stdout.trim()}`);
  return parts.join('; ');
}

function readSectionPort(configText, sectionName) {
  let inSection = false;
  for (const line of configText.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/)?.[1];
    if (section) {
      inSection = section === sectionName;
      continue;
    }
    if (!inSection) continue;
    const match = line.match(/^\s*port\s*=\s*(\d+)\s*$/);
    if (match) return Number(match[1]);
  }
  return null;
}

async function readExpectedStackRoot() {
  const isolatedProjectRoot = path.resolve(
    APPLICATION_ROOT,
    '..',
    EXPECTED_PROJECT_DIRECTORY,
  );
  const configPath = path.join(isolatedProjectRoot, 'supabase', 'config.toml');
  let configText;
  try {
    configText = await readFile(configPath, 'utf8');
  } catch {
    throw new Error(
      `Refusing database test: expected isolated project config is missing at ${configPath}.`,
    );
  }

  const projectId = configText.match(/^\s*project_id\s*=\s*"([^"]+)"\s*$/m)?.[1];
  const configuredDatabasePort = readSectionPort(configText, 'db');
  if (projectId !== EXPECTED_PROJECT_ID || !/^\[experimental\]\s*\r?\n\s*stack\s*=\s*true\s*$/m.test(configText)) {
    throw new Error(
      `Refusing database test: expected ${EXPECTED_PROJECT_DIRECTORY} with project_id=${EXPECTED_PROJECT_ID} and experimental stack support.`,
    );
  }
  if (!Number.isInteger(configuredDatabasePort) || configuredDatabasePort < 1 || configuredDatabasePort > 65535) {
    throw new Error('Refusing database test: isolated project has no valid [db].port configuration.');
  }

  const supabaseHome = process.env.SUPABASE_HOME
    ? path.resolve(process.env.SUPABASE_HOME)
    : path.join(process.env.USERPROFILE || homedir(), '.supabase');

  async function readStateFromHome() {
    const stackDirectory = path.join(supabaseHome, 'stacks', EXPECTED_STACK_ID);
    const statePath = path.join(stackDirectory, 'state.json');
    let stateText;
    try {
      stateText = await readFile(statePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`Refusing database test: expected stack state cannot be read at ${statePath}.`);
    }

    let state;
    try {
      state = JSON.parse(stateText);
    } catch {
      throw new Error(`Refusing database test: expected stack state is malformed at ${statePath}.`);
    }

    const identity = state !== null && typeof state === 'object' && !Array.isArray(state)
      ? state.identity
      : null;
    if (
      identity === null
      || typeof identity !== 'object'
      || Array.isArray(identity)
      || typeof identity.stackName !== 'string'
      || typeof identity.projectRoot !== 'string'
      || identity.projectRoot.trim().length === 0
    ) {
      throw new Error(`Refusing database test: malformed stack identity in ${statePath}.`);
    }

    const databaseInstances = Array.isArray(state.instances)
      ? state.instances.filter((instance) => instance.creation?.service === 'database')
      : [];
    const databaseInstance = databaseInstances[0];
    const sqlEndpoint = databaseInstance?.creation?.endpoints?.sql;
    const validSqlEndpoint =
      sqlEndpoint !== null
      && typeof sqlEndpoint === 'object'
      && !Array.isArray(sqlEndpoint)
      && Object.hasOwn(sqlEndpoint, 'port')
      && Object.keys(sqlEndpoint).length === 1
      && typeof sqlEndpoint.port === 'number'
      && Number.isInteger(sqlEndpoint.port)
      && sqlEndpoint.port >= 1
      && sqlEndpoint.port <= 65535;
    const configuredStackDatabasePort = validSqlEndpoint ? sqlEndpoint.port : null;
    if (
      state.id !== EXPECTED_STACK_ID
      || state.runtime !== 'docker'
      || identity.stackName !== EXPECTED_STACK_NAME
      || normalizeWindowsPath(identity.projectRoot)
        !== normalizeWindowsPath(isolatedProjectRoot)
      || databaseInstances.length !== 1
      || databaseInstance?.id !== EXPECTED_DATABASE_INSTANCE_ID
      || databaseInstance.creation?.service !== 'database'
      || databaseInstance.creation?.pin?.image !== EXPECTED_DATABASE_IMAGE
      || !validSqlEndpoint
      || configuredStackDatabasePort !== configuredDatabasePort
    ) {
      throw new Error(
        `Refusing database test: Supabase stack state at ${statePath} does not exactly match stack ${EXPECTED_STACK_ID}, ${EXPECTED_PROJECT_DIRECTORY}/${EXPECTED_STACK_NAME}, and configured SQL port ${configuredDatabasePort}.`,
      );
    }

    const stackRoot = path.join(stackDirectory, 'data');
    return {
      statePath,
      stackRoot,
      stackId: state.id,
      configuredDatabasePort,
      validatedIdentity: {
        stackId: state.id,
        runtime: state.runtime,
        stackName: identity.stackName,
        projectRoot: normalizeWindowsPath(identity.projectRoot),
        databaseInstanceCount: databaseInstances.length,
        databaseInstanceId: databaseInstance.id,
        databaseService: databaseInstance.creation.service,
        databaseImage: databaseInstance.creation.pin.image,
        sqlEndpointPort: sqlEndpoint.port,
        stackRoot: normalizeWindowsPath(stackRoot),
      },
    };
  }

  const selectedState = await readStateFromHome();
  if (!selectedState) {
    throw new Error(
      `Refusing database test: expected stack state is absent from authoritative Supabase home ${supabaseHome}.`,
    );
  }
  return selectedState;
}

async function inspectExpectedDatabaseContainer() {
  const { stackRoot, stackId, configuredDatabasePort } = await readExpectedStackRoot();
  let candidateOutput;
  try {
    ({ stdout: candidateOutput } = await execFileAsync(
      'docker',
      [
        'ps', '--all',
        '--filter', 'label=com.supabase.service=database',
        '--format', '{{.ID}}',
      ],
      { timeout: INSPECT_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    ));
  } catch (error) {
    throw new Error(
      `Refusing database test: Docker could not discover Supabase database-service containers. ${error.stderr?.trim() ?? error.message}`,
    );
  }

  const candidateIds = candidateOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const matchingContainers = [];
  const format = [
    '{{json .Config.Labels}}',
    '{{.Config.Image}}',
    '{{.Id}}',
    '{{.State.Status}}',
    '{{json .NetworkSettings.Ports}}',
  ].join('|');

  for (const candidateId of candidateIds) {
    if (!/^[a-f0-9]{12,64}$/i.test(candidateId)) {
      throw new Error('Refusing database test: Docker returned a malformed database container ID.');
    }

    let inspectOutput;
    try {
      ({ stdout: inspectOutput } = await execFileAsync(
        'docker',
        ['inspect', '--type=container', '--format', format, candidateId],
        { timeout: INSPECT_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      ));
    } catch (error) {
      throw new Error(
        `Refusing database test: Docker could not verify discovered database container ${candidateId}. ${error.stderr?.trim() ?? error.message}`,
      );
    }

    const fields = inspectOutput.trim().split('|');
    if (fields.length !== 5) {
      throw new Error(`Refusing database test: Docker returned incomplete identity metadata for ${candidateId}.`);
    }

    let labels;
    let publishedPorts;
    try {
      labels = JSON.parse(fields[0]);
      publishedPorts = JSON.parse(fields[4]);
    } catch {
      throw new Error(`Refusing database test: Docker returned malformed metadata for ${candidateId}.`);
    }
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
      throw new Error(`Refusing database test: Docker returned invalid labels for ${candidateId}.`);
    }

    const composeProject = labels['com.docker.compose.project'];
    const actualStackRoot = labels['com.supabase.stack-root'];
    const stackLabel = labels['com.supabase.stack'];
    const databaseBindings = Array.isArray(publishedPorts?.['5432/tcp'])
      ? publishedPorts['5432/tcp']
      : [];
    const databaseBinding = databaseBindings[0];
    const publishedHostPort = databaseBinding?.HostPort;
    const identityMatches =
      fields[2].toLowerCase().startsWith(candidateId.toLowerCase())
      && fields[3] === 'running'
      && fields[1] === EXPECTED_DATABASE_IMAGE
      && labels['com.supabase.service'] === 'database'
      && [EXPECTED_STACK_NAME, stackId].includes(stackLabel)
      && normalizeWindowsPath(actualStackRoot ?? '') === normalizeWindowsPath(stackRoot)
      && composeProject === EXPECTED_COMPOSE_PROJECT;
    const bindingMatches =
      databaseBindings.length === 1
      && databaseBinding !== null
      && typeof databaseBinding === 'object'
      && databaseBinding.HostIp === '127.0.0.1'
      && /^\d+$/.test(publishedHostPort ?? '')
      && Number(publishedHostPort) >= 1
      && Number(publishedHostPort) <= 65535;

    if (identityMatches && bindingMatches) {
      matchingContainers.push(candidateId);
    }
  }

  if (matchingContainers.length !== 1) {
    throw new Error(
      `Refusing database test: expected exactly one running PostgreSQL container matching isolated stack ${stackId}; found ${matchingContainers.length}.`,
    );
  }

  // The configured SQL port validates project/stack configuration. The
  // runtime host port is dynamically assigned and only validated above; psql
  // runs through docker exec, never through the published host port.
  assert.ok(configuredDatabasePort >= 1 && configuredDatabasePort <= 65535);
  return matchingContainers[0];
}

function createPsqlProcess(containerName, label) {
  const child = spawn(
    'docker',
    [
      'exec', '-i', containerName,
      'psql', '-U', 'postgres', '-d', 'postgres',
      '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  let lineBuffer = '';
  let exitInfo = null;
  let terminationPromise = null;
  const lineWaiters = new Set();
  const exitPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
      for (const waiter of lineWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(describeProcessError(label, { ...exitInfo, stderr, stdout })));
      }
      lineWaiters.clear();
    });
  });

  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    lineBuffer += chunk;
    const lines = lineBuffer.split(/\r?\n/);
    lineBuffer = lines.pop() ?? '';
    for (const line of lines) {
      for (const waiter of [...lineWaiters]) {
        if (waiter.predicate(line)) {
          lineWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(line);
        }
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => {
    stderr += `${error.message}\n`;
  });

  function waitForLine(predicate, timeoutMs) {
    if (exitInfo) {
      return Promise.reject(new Error(describeProcessError(label, { ...exitInfo, stderr, stdout })));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          lineWaiters.delete(waiter);
          reject(new Error(describeProcessError(
            `${label} timed out waiting for PostgreSQL output after ${timeoutMs} ms`,
            { ...exitInfo, stderr, stdout },
          )));
        }, timeoutMs),
      };
      lineWaiters.add(waiter);
    });
  }

  function write(input) {
    if (exitInfo || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error(describeProcessError(label, { ...exitInfo, stderr, stdout }));
    }
    child.stdin.write(input);
  }

  function waitForClose(timeoutMs) {
    if (exitInfo) return Promise.resolve(exitInfo);
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('close', onClose);
        resolve(result);
      };
      const onClose = (code, signal) => finish({ code, signal });
      const timer = setTimeout(() => finish(null), timeoutMs);
      child.once('close', onClose);
    });
  }

  function terminate() {
    if (exitInfo) return Promise.resolve(exitInfo);
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    if (terminationPromise) return terminationPromise;

    terminationPromise = (async () => {
      const attemptedSignals = [];
      const signalErrors = [];
      const sendSignal = (signal) => {
        attemptedSignals.push(signal);
        try {
          child.kill(signal);
        } catch (error) {
          signalErrors.push(`${signal}: ${error.message}`);
        }
      };

      sendSignal('SIGTERM');
      let result = await waitForClose(CHILD_STOP_TIMEOUT_MS);
      if (result) return result;

      sendSignal('SIGKILL');
      result = await waitForClose(CHILD_STOP_TIMEOUT_MS);
      if (result) return result;

      throw new Error(describeProcessError(
        `${label} termination could not be confirmed after ${attemptedSignals.join(' then ')}`,
        {
          ...exitInfo,
          stderr: [stderr, ...signalErrors].filter(Boolean).join('\n'),
          stdout,
          signal: attemptedSignals.join(', '),
        },
      ));
    })();
    return terminationPromise;
  }

  return {
    child,
    label,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get exitInfo() { return exitInfo; },
    exitPromise,
    waitForLine,
    write,
    terminate,
  };
}

async function runPsqlOnce(containerName, label, sql) {
  const process = createPsqlProcess(containerName, label);
  let timeout;
  try {
    process.write(`${sql}\n\\q\n`);
    const exit = await Promise.race([
      process.exitPromise,
      new Promise((_, reject) => {
        timeout = setTimeout(async () => {
          try {
            const exit = await process.terminate();
            reject(new Error(describeProcessError(
              `${label} timed out after ${QUERY_TIMEOUT_MS} ms`,
              { ...exit, stderr: process.stderr, stdout: process.stdout },
            )));
          } catch (terminationError) {
            const timeoutError = new Error(describeProcessError(
              `${label} timed out after ${QUERY_TIMEOUT_MS} ms`,
              { ...process.exitInfo, stderr: process.stderr, stdout: process.stdout },
            ));
            reject(new AggregateError(
              [timeoutError, terminationError],
              `${label} timed out and its child process could not be confirmed stopped.`,
            ));
          }
        }, QUERY_TIMEOUT_MS);
      }),
    ]);
    if (exit.code !== 0) {
      throw new Error(describeProcessError(label, { ...exit, stderr: process.stderr, stdout: process.stdout }));
    }
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    try {
      await process.terminate();
    } catch (terminationError) {
      throw new AggregateError(
        [error, terminationError],
        `${label} failed and its child process could not be confirmed stopped.`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForExit(process, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      process.exitPromise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(
          describeProcessError(`${process.label} did not exit within ${timeoutMs} ms`, {
            ...process.exitInfo,
            stderr: process.stderr,
            stdout: process.stdout,
          }),
        )), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function stopAll(processes) {
  await Promise.all(processes.map((process) => process.terminate()));
}

const containerName = await inspectExpectedDatabaseContainer();
const conversationId = randomUUID();
const sessionId = `gate1-turn-reservation-${conversationId}`;
const idempotencyKey = randomUUID();
const fingerprint = 'a'.repeat(64);
const readyMarker = () => `GATE1_READY_${randomUUID().replaceAll('-', '')}`;
const processes = [];
let fixtureCreated = false;
let primaryError = null;
let cleanupError = null;
let childStopError = null;

try {
  fixtureCreated = true;
  await runPsqlOnce(
    containerName,
    'Conversation fixture setup',
    `INSERT INTO public.conversations (id, session_id) VALUES ('${conversationId}', '${sessionId}');`,
  );
  const workers = [0, 1].map((index) => {
    const worker = createPsqlProcess(containerName, `Reservation connection ${index + 1}`);
    processes.push(worker);
    return { worker, marker: readyMarker() };
  });

  for (const { worker, marker } of workers) {
    worker.ready = worker.waitForLine((line) => line === marker, READY_TIMEOUT_MS);
    worker.write(`BEGIN;\nSET LOCAL ROLE service_role;\nSET LOCAL statement_timeout = '15s';\nSELECT '${marker}';\n`);
  }

  await Promise.all(workers.map(({ worker }) => worker.ready));

  const reservationSql = `
SELECT public.reserve_conversation_turn_v2(
  '${conversationId}', '${idempotencyKey}', '${fingerprint}'
);
COMMIT;
\\q
`;
  const resultWaiters = workers.map(({ worker }) =>
    worker.waitForLine((line) => line.startsWith('{'), QUERY_TIMEOUT_MS));

  // Both sessions have completed BEGIN and SET ROLE; write the call to each
  // connection in this same event-loop turn to release the barrier together.
  for (const { worker } of workers) {
    worker.write(reservationSql);
  }

  const resultLines = await Promise.all(resultWaiters);
  const exits = await Promise.all(workers.map(({ worker }) => waitForExit(worker, QUERY_TIMEOUT_MS)));
  for (let index = 0; index < workers.length; index += 1) {
    if (exits[index].code !== 0) {
      throw new Error(describeProcessError(workers[index].worker.label, {
        ...exits[index],
        stderr: workers[index].worker.stderr,
        stdout: workers[index].worker.stdout,
      }));
    }
  }

  const payloads = resultLines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`A reservation connection returned malformed JSON: ${line}`);
    }
  });
  assert.deepEqual(payloads.map((payload) => payload.reservation_claimed).sort(), [false, true]);
  assert.ok(payloads.every((payload) => payload.turn?.status === 'in_flight'));

  console.log('Gate 1 concurrent turn reservation test passed (one claimed; one observed in_flight).');
} catch (error) {
  primaryError = error;
} finally {
  try {
    await stopAll(processes);
  } catch (error) {
    childStopError = error;
  }
  if (fixtureCreated) {
    try {
      await runPsqlOnce(
        containerName,
        'Conversation fixture cleanup',
        `DELETE FROM public.conversations WHERE id = '${conversationId}';`,
      );
    } catch (error) {
      cleanupError = error;
    }
  }
}

const followUpErrors = [cleanupError, childStopError].filter(Boolean);
if (primaryError && followUpErrors.length > 0) {
  throw new AggregateError([primaryError, ...followUpErrors], 'Concurrency test failed and cleanup also reported errors.');
}
if (primaryError) throw primaryError;
if (followUpErrors.length === 1) throw followUpErrors[0];
if (followUpErrors.length > 1) {
  throw new AggregateError(followUpErrors, 'Concurrency test cleanup reported errors.');
}

import Fastify from 'fastify';
import cors from '@fastify/cors';
import { env } from './config/env.js';
import logger from './utils/logger.js';
import prisma from './core/database/client.js';
import redis from './core/database/redis.js';
import webhookRoutes from './routes/webhook.js';
import oxfordWebhookRoutes from './routes/oxford-webhook.js';
import { registerAdminRoutes } from './api/admin.routes.js';
import { registerProtectedAdminRoutes } from './api/admin-auth.js';
import { registerPanel } from './panel/routes.js';
import { makePrismaDataSource } from './panel/queries.js';
import * as sheetsSyncJob from './jobs/sheets-sync.job.js';
import * as followUpJob from './jobs/followup.job.js';
import * as advisorSlaJob from './jobs/advisor-sla.job.js';
import * as wsCasesJob from './jobs/ws-cases.job.js';
import * as templateHealthJob from './jobs/template-health.job.js';

/**
 * Main application entry point
 *
 * Initializes Fastify server with:
 * - CORS support
 * - Health check endpoint
 * - WhatsApp webhook routes
 * - Admin routes
 * - Graceful shutdown handling
 *
 * Updated: 2026-05-04 - Miri personality deployment
 */

// Create Fastify instance
const fastify = Fastify({
  // Railway termina HTTPS en su proxy: confiar en X-Forwarded-* para conocer la
  // IP real del cliente (registro de accesos rechazados a /admin).
  trustProxy: true,
  logger: {
    level: env.LOG_LEVEL,
    transport: env.NODE_ENV === 'development'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'HH:MM:ss Z',
            ignore: 'pid,hostname',
          },
        }
      : undefined,
  },
  disableRequestLogging: env.NODE_ENV === 'production',
  requestIdLogLabel: 'reqId',
  requestIdHeader: 'x-request-id',
});

// Register CORS
// CORS abierto para los webhooks; el panel (/panel) queda FUERA: solo su propio origen.
await fastify.register(cors, {
  hook: 'onRequest',
  delegator: (req, cb) => cb(null, String(req.url || '').startsWith('/panel')
    ? { origin: false }
    : { origin: true, methods: ['GET', 'POST'] }),
});

// Ready check endpoint (for Railway health checks)
// Returns 200 as soon as server is listening, without checking dependencies
fastify.get('/ready', async (request, reply) => {
  return {
    status: 'ready',
    timestamp: new Date().toISOString(),
  };
});

// Health check endpoint (detailed diagnostics)
fastify.get('/health', async (request, reply) => {
  try {
    // Check database connection
    await prisma.$queryRaw`SELECT 1`;

    // Check Redis connection
    await redis.getClient().ping();

    // Get job statuses
    const syncJobStatus = sheetsSyncJob.getSyncJobStatus();
    const followUpJobStatus = followUpJob.getFollowUpJobStatus();
    const advisorSlaJobStatus = advisorSlaJob.getAdvisorSlaJobStatus();
    const templateHealthJobStatus = templateHealthJob.getTemplateHealthJobStatus();

    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: 'connected',
      redis: 'connected',
      jobs: {
        sheetsSync: syncJobStatus,
        followUp: followUpJobStatus,
        oxfordAdvisorSla: advisorSlaJobStatus,
        advisorTemplateHealth: templateHealthJobStatus,
      },
    };
  } catch (error) {
    reply.status(503);
    return {
      status: 'error',
      timestamp: new Date().toISOString(),
      error: error.message,
    };
  }
});

// Root endpoint
fastify.get('/', async (request, reply) => {
  return {
    name: 'Grupo Work & Study - WhatsApp Automation System',
    version: '1.0.0',
    phase: 'Fase 2 - Travel with Google Sheets Integration',
    status: 'running',
    features: [
      'Claude AI conversational bot',
      'Google Sheets dynamic backend',
      'School detection',
      'Lead scoring',
      'Automatic follow-ups',
      'Material sending',
      'Advisor handoff',
    ],
  };
});

// Register WhatsApp webhook routes (Travel)
await fastify.register(webhookRoutes);

// Register Oxford Education webhook routes (isolated /webhook/oxford)
await fastify.register(oxfordWebhookRoutes);

// Register admin routes
// Solo con `Authorization: Bearer <ADMIN_API_TOKEN>`; sin token, 404 (ver api/admin-auth.js).
await registerProtectedAdminRoutes(fastify, registerAdminRoutes, () => env.ADMIN_API_TOKEN);

// Panel de prospectos (/panel): solo lectura, con login. Ver src/panel/.
await registerPanel(fastify, {
  db: prisma,
  redis: redis.getClient(),
  dataSource: makePrismaDataSource(prisma, { excludePhones: env.PANEL_EXCLUDE_PHONES }),
    linkSecret: env.PANEL_LINK_SECRET || null,
});

// Graceful shutdown
const shutdown = async (signal) => {
  logger.info(`Received ${signal}, starting graceful shutdown...`);

  try {
    // Stop background jobs
    sheetsSyncJob.stopSyncJob();
    logger.info('Sheets sync job stopped');

    followUpJob.stopFollowUpJob();
    logger.info('Follow-up job stopped');

    advisorSlaJob.stopAdvisorSlaJob();
    wsCasesJob.stopWsCasesJob();
    logger.info('Oxford advisor SLA job stopped');

    templateHealthJob.stopTemplateHealthJob();

    // Stop accepting new requests
    await fastify.close();
    logger.info('Fastify server closed');

    // Disconnect from database
    await prisma.$disconnect();
    logger.info('Database disconnected');

    // Disconnect from Redis
    await redis.disconnect();
    logger.info('Redis disconnected');

    logger.info('Graceful shutdown completed');
    process.exit(0);
  } catch (error) {
    logger.error({ err: error }, 'Error during shutdown');
    process.exit(1);
  }
};

// Register shutdown handlers
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Handle uncaught errors
process.on('uncaughtException', (error) => {
  logger.error({ err: error }, 'Uncaught exception');
  shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ reason, promise }, 'Unhandled rejection');
  shutdown('unhandledRejection');
});

// Start server
const start = async () => {
  try {
    await fastify.listen({
      port: env.PORT,
      host: '0.0.0.0',
    });

    logger.info(`Server listening on port ${env.PORT}`);
    logger.info(`Environment: ${env.NODE_ENV}`);
    logger.info(`Log level: ${env.LOG_LEVEL}`);

    // Start background jobs after server is running
    logger.info('Starting background jobs...');

    // Start Google Sheets sync job (every 5 minutes)
    await sheetsSyncJob.startSyncJob();
    logger.info('Sheets sync job started');

    // Start follow-up job (every hour)
    followUpJob.startFollowUpJob();
    logger.info('Follow-up job started');

    // Start Oxford advisor SLA job (poll every minute; reasigna leads sin
    // confirmación de asesor tras OXED_ADVISOR_SLA_MINUTES)
    advisorSlaJob.startAdvisorSlaJob();
    wsCasesJob.startWsCasesJob();
    logger.info('Oxford advisor SLA job started');

    // Chequeo de plantillas de aviso a asesoras (UTILITY + APPROVED en Meta), cada 6 h.
    templateHealthJob.startTemplateHealthJob();

    logger.info('All background jobs started successfully');

  } catch (error) {
    logger.error({ err: error }, 'Error starting server');
    process.exit(1);
  }
};

start();

import type { FastifyInstance } from 'fastify';
import { mastersRoutes } from './masters.js';
import { salesRoutes } from './sales.js';
import { procurementRoutes } from './procurement.js';
import { estimationRoutes } from './estimation.js';
import { quotationRoutes } from './quotation.js';
import { documentRoutes } from './documents.js';
import { priceHistoryRoutes } from './price-history.js';
import { dealDeskRoutes } from './dealdesk.js';
import { reportRoutes } from './reports.js';
import { adminRoutes } from './admin.js';
import { ticketRoutes } from './tickets.js';
import { serviceAssetRoutes } from './service-assets.js';
import { knowledgeRoutes } from './knowledge.js';
import { orderRoutes } from './orders.js';
import { projectRoutes } from './projects.js';

export async function registerModules(app: FastifyInstance) {
  await app.register(mastersRoutes);
  await app.register(salesRoutes);
  await app.register(procurementRoutes);
  await app.register(estimationRoutes);
  await app.register(quotationRoutes);
  await app.register(documentRoutes);
  await app.register(priceHistoryRoutes);
  await app.register(dealDeskRoutes);
  await app.register(reportRoutes);
  await app.register(adminRoutes);
  await app.register(ticketRoutes);
  await app.register(serviceAssetRoutes);
  await app.register(knowledgeRoutes);
  await app.register(orderRoutes);
  await app.register(projectRoutes);
}

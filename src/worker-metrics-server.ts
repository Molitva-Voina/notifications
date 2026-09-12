import { createServer, type Server } from 'node:http';
import type { NotificationMetrics } from './metrics';

export function startWorkerMetricsServer(port: number, metrics: NotificationMetrics, bearerToken: string): Server {
  return createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url !== '/metrics') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"ROUTE_NOT_FOUND"}}');
      return;
    }
    if (bearerToken && req.headers.authorization !== `Bearer ${bearerToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"METRICS_AUTH_REQUIRED"}}');
      return;
    }
    res.writeHead(200, { 'content-type': metrics.registry.contentType });
    res.end(await metrics.registry.metrics());
  }).listen(port, '0.0.0.0');
}

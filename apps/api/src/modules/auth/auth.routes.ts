import { FastifyPluginAsync } from 'fastify';

export const authRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/session', async (request, reply) => {
    return {
      userId: request.session.userId,
      isAnonymous: !request.session.userId,
      sessionId: request.session.id,
    };
  });

  // Вход по email не готов: письма не отправляются, проверить код нельзя.
  // Прежняя заглушка принимала любой код и открывала чужие резюме.
  for (const step of ['request', 'verify']) {
    fastify.post(`/auth/email/${step}`, async (request, reply) => {
      return reply.status(501).send({
        error: { code: 'NOT_AVAILABLE', message: 'Вход по email пока недоступен' },
      });
    });
  }

  fastify.post('/auth/logout', async (request, reply) => {
    reply.clearCookie('sid', { path: '/' });
    return reply.status(204).send();
  });
};

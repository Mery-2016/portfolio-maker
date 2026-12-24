import { FastifyPluginAsync } from 'fastify';
import { dbStore } from '../../db/index.js';

const MAX_PHOTO = 1.5 * 1024 * 1024;
const CHANGED = { error: { code: 'VERSION_CONFLICT', message: 'Резюме изменилось. Попробуйте ещё раз' } };

function imageType(file: Buffer) {
  if (file.subarray(0, 4).toString('latin1') === 'RIFF' && file.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (file.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (file[0] === 0xff && file[1] === 0xd8) return 'image/jpeg';
  return null;
}

export const photosRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/resumes/:id/photo', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resume = await dbStore.getResume(id, request.session);
    if (!resume) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Резюме не найдено' },
      });
    }

    const data = await request.file();
    if (!data) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Файл не найден' },
      });
    }

    const buffer = await data.toBuffer();
    if (buffer.length > MAX_PHOTO) {
      return reply.status(413).send({
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Фото слишком большое. Выберите файл поменьше' },
      });
    }

    const type = imageType(buffer);
    if (!type) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Это не фото. Выберите файл JPG, PNG или WebP' },
      });
    }

    // Фото хранится в самом резюме: папка сервера на Vercel временная, файл из неё пропадал.
    const photoUrl = `data:${type};base64,${buffer.toString('base64')}`;
    const photoKey = '';

    // Update resume data
    const result = await dbStore.updateResume(
      id,
      resume.version,
      {
        personal: {
          ...resume.data.personal,
          photoKey,
          photoUrl,
        },
      },
      request.session
    );

    if (result.status !== 'ok') return reply.status(409).send(CHANGED);
    return { photoKey, photoUrl };
  });

  fastify.delete('/resumes/:id/photo', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resume = await dbStore.getResume(id, request.session);
    if (!resume) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Резюме не найдено' },
      });
    }

    const result = await dbStore.updateResume(
      id,
      resume.version,
      {
        personal: {
          ...resume.data.personal,
          photoKey: '',
          photoUrl: '',
        },
      },
      request.session
    );

    if (result.status !== 'ok') return reply.status(409).send(CHANGED);
    return reply.status(204).send();
  });
};

-- Permite guardar os modelos 3D gerados (GLB) no bucket privado, até 50 MB (limite do plano grátis).
update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg','image/png','image/webp','image/heic',
      'audio/mpeg','audio/mp4','audio/webm','audio/ogg','model/gltf-binary','application/octet-stream']
where id = 'referencias';

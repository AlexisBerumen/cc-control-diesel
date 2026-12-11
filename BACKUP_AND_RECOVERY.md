# Respaldo y recuperación — C&C Diesel App

## Respaldo operativo

La administradora puede descargar un respaldo desde **Panel > Descargar respaldo**. El archivo JSON contiene las unidades, choferes, cargas, compras, inventario, movimientos, lecturas de odómetro, bitácoras y enlaces a evidencias. No incluye contraseñas, sesiones ni credenciales de Motive.

Recomendación operativa:

1. Descargar un respaldo al cierre de cada semana y antes de cambios importantes.
2. Guardarlo en una carpeta de empresa con acceso restringido y nombrarlo con su fecha.
3. Verificar que Railway/PostgreSQL tenga su política de respaldo habilitada.
4. Conservar por separado las evidencias en Cloudinary; el respaldo conserva sus enlaces.

## Recuperación

No se debe restaurar directamente desde la aplicación. Ante una pérdida o un error:

1. Detener cambios en la plataforma y conservar el último respaldo descargado.
2. Restaurar primero la base de datos desde el respaldo de Railway/PostgreSQL más reciente.
3. Comparar los registros posteriores contra el JSON operativo descargado.
4. Validar 3 cargas, los saldos de Hobbs/Orla, una compra y una evidencia de Cloudinary antes de reabrir el sistema.

Una vez al mes, realizar esta revisión en un entorno de prueba o con acompañamiento técnico. Nunca restaurar sobre producción sin confirmar la fecha objetivo.

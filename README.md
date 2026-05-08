# 📡 ChromeCaster

Transmití películas con subtítulos desde tu PC a cualquier Chromecast, directo desde el browser.

---

## Requisitos

- **Node.js 16+** — https://nodejs.org (descargá el instalador LTS para Windows)
- Tu PC y el Chromecast en **la misma red Wi-Fi**
- Archivos de video (`.mp4`, `.mkv`, `.avi`, `.webm`) y subtítulos (`.srt`)

---

## Instalación (primera vez)

```bash
# 1. Abrí una terminal (PowerShell o CMD) en la carpeta del proyecto
# 2. Instalá las dependencias
npm install
```

---

## Uso

### 1. Arrancá el servidor

```bash
node server.js
```

Vas a ver algo como:
```
🎬 ChromeCaster corriendo en http://localhost:3000
📁 Carpeta de medios: C:\...\media
🌐 IP local: 192.168.1.XX
```

### 2. Copiá tus archivos

Copiá los archivos de video y `.srt` a la carpeta **`media/`** del proyecto.

> 💡 Si el nombre del `.srt` coincide con el del video (ej: `pelicula.mp4` + `pelicula.srt`),
> se van a auto-detectar.

### 3. Abrí la interfaz

Abrí tu browser en: **http://localhost:3000**

### 4. Transmitir

1. **Buscá dispositivos** o ingresá la IP de tu Chromecast manualmente
2. **Seleccioná** el video y el subtítulo
3. Hacé clic en **▶ Iniciar transmisión**

---

## Formatos soportados

| Video | Subtítulos |
|-------|------------|
| `.mp4` ✅ (recomendado) | `.srt` ✅ |
| `.webm` ✅ | |
| `.mkv` ⚠️ (puede no funcionar sin conversión) | |
| `.avi` ⚠️ (puede no funcionar sin conversión) | |

> ⚠️ El Chromecast soporta nativamente H.264 en MP4/WebM. Si tu video es MKV o AVI,
> puede que necesités convertirlo primero con [HandBrake](https://handbrake.fr/) a MP4.

---

## Encontrar la IP de tu Chromecast

Si la búsqueda automática no funciona:

1. Abrí la app **Google Home** en tu celular
2. Seleccioná tu Chromecast → ⚙️ Configuración → **Información del dispositivo**
3. Buscá la **Dirección IP**

---

## Solución de problemas

| Problema | Solución |
|----------|----------|
| No encuentra el Chromecast | Ingresá la IP manualmente desde Google Home |
| El video no carga | Convertí a MP4 con HandBrake |
| Sin subtítulos | Verificá que el `.srt` esté en la carpeta `media/` |
| Error de conexión | Verificá que ambos dispositivos estén en la misma red |

---

## Controles disponibles

- ▶ / ⏸ Play / Pausa
- ⏪ / ⏩ Saltar ±30 segundos
- Barra de progreso clickeable
- Control de volumen
- ⏹ Detener transmisión

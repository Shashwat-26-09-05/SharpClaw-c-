'use strict';

(function scheduleCosmosEngine() {
    const start = () => {
        const canvas = document.getElementById('space-canvas');
        if (!canvas) return;
        const ctx = canvas.getContext('2d', { alpha: true });
        if (!ctx) return;

        const prefersReducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const isSmallScreen = window.matchMedia?.('(max-width: 900px)').matches;
        const lowPowerDevice =
            (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4) ||
            (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4);

        const isHomePage =
            window.location.pathname === '/' ||
            window.location.pathname.endsWith('index.html') ||
            window.location.pathname === '' ||
            window.location.pathname.endsWith('/');

        const useLightMode = prefersReducedMotion || (isSmallScreen && lowPowerDevice);
        const shouldDrawGlobe = isHomePage && !useLightMode;
        const starDensityDivisor = useLightMode ? 7600 : 4300;
        const numPoints = shouldDrawGlobe ? (isSmallScreen ? 520 : 920) : 0;
        const globeRadius = isSmallScreen ? 170 : 220;
        const fov = isSmallScreen ? 340 : 400;
        const targetFps = useLightMode ? 24 : 30;
        const minFrameDelta = 1000 / targetFps;
        const sortEveryNFrames = useLightMode ? 10 : 4;

        let width = 0;
        let height = 0;
        let stars = [];
        let shoots = [];
        let points = [];
        let animationRunning = true;
        let frameCount = 0;
        let lastFrameTime = 0;
        let resizeRaf = 0;

        let angleX = 0;
        let angleY = 0;
        let targetAngleX = 0;
        let targetAngleY = 0;

        class Point3D {
            constructor(i, total) {
                const phi = Math.acos(-1 + (2 * i) / total);
                const theta = Math.sqrt(total * Math.PI) * phi;
                this.x = globeRadius * Math.cos(theta) * Math.sin(phi);
                this.y = globeRadius * Math.sin(theta) * Math.sin(phi);
                this.z = globeRadius * Math.cos(phi);
            }

            rotate(ax, ay) {
                const cosY = Math.cos(ay);
                const sinY = Math.sin(ay);
                const x1 = this.x * cosY - this.z * sinY;
                const z1 = this.x * sinY + this.z * cosY;
                const cosX = Math.cos(ax);
                const sinX = Math.sin(ax);
                const y1 = this.y * cosX - z1 * sinX;
                const z2 = this.y * sinX + z1 * cosX;
                this.x = x1;
                this.y = y1;
                this.z = z2;
            }
        }

        function buildStars() {
            const count = Math.max(35, Math.floor((width * height) / starDensityDivisor));
            stars = [];
            for (let i = 0; i < count; i++) {
                stars.push({
                    x: Math.random() * width,
                    y: Math.random() * height,
                    r: Math.random() * (useLightMode ? 0.9 : 1.2) + 0.2,
                    alpha: Math.random() * 0.6 + 0.15,
                    twinkle: Math.random() * (useLightMode ? 0.007 : 0.01) + 0.002,
                    dir: Math.random() > 0.5 ? 1 : -1
                });
            }
        }

        function buildGlobe() {
            points = [];
            if (!shouldDrawGlobe || numPoints <= 0) return;
            for (let i = 0; i < numPoints; i++) {
                points.push(new Point3D(i, numPoints));
            }
        }

        function spawnShoot() {
            if (useLightMode) return;
            const startX = Math.random() * width;
            const startY = Math.random() * height * 0.4;
            const angle = (Math.random() * 30 + 15) * (Math.PI / 180);
            const speed = Math.random() * 12 + 8;
            shoots.push({
                x: startX,
                y: startY,
                vx: Math.cos(angle) * speed,
                vy: Math.sin(angle) * speed,
                life: 1,
                decay: Math.random() * 0.03 + 0.01
            });
        }

        function resize() {
            width = canvas.width = window.innerWidth;
            height = canvas.height = window.innerHeight;
            buildStars();
            buildGlobe();
        }

        function drawStars() {
            ctx.fillStyle = '#fff';
            for (const star of stars) {
                star.alpha += star.twinkle * star.dir;
                if (star.alpha > 0.8 || star.alpha < 0.1) star.dir *= -1;
                ctx.globalAlpha = star.alpha;
                ctx.beginPath();
                ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.globalAlpha = 1;
        }

        function drawGlobe() {
            if (!shouldDrawGlobe) return;
            const scrollThreshold = 500;
            const globeOpacity = Math.max(0, 1 - (window.scrollY / scrollThreshold));
            if (globeOpacity <= 0) return;

            const grad = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, globeRadius * 1.8);
            grad.addColorStop(0, `rgba(255, 180, 0, ${0.05 * globeOpacity})`);
            grad.addColorStop(1, 'transparent');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, width, height);

            angleX += (targetAngleX - angleX) * 0.05;
            angleY += (targetAngleY - angleY) * 0.05;

            if (frameCount % sortEveryNFrames === 0) {
                points.sort((a, b) => b.z - a.z);
            }

            for (const point of points) {
                point.rotate(0.001 + angleX, 0.0015 + angleY);
                const scale = fov / (fov + point.z);
                const x2d = (point.x * scale) + width / 2;
                const y2d = (point.y * scale) + height / 2;
                const baseOpacity = Math.max(0.2, (fov - point.z) / (fov * 1.3));
                const finalOpacity = baseOpacity * globeOpacity;
                const size = Math.max(0.8, scale * 2.2);
                const hue = point.z > -100 ? 25 : 340;

                ctx.fillStyle = `hsla(${hue}, 95%, 75%, ${finalOpacity})`;
                ctx.beginPath();
                ctx.arc(x2d, y2d, size, 0, Math.PI * 2);
                ctx.fill();

                if (point.z > 150) {
                    ctx.shadowBlur = 10;
                    ctx.shadowColor = `hsla(${hue}, 90%, 70%, ${finalOpacity * 0.5})`;
                    ctx.fill();
                    ctx.shadowBlur = 0;
                }
            }
        }

        function drawShoots() {
            if (useLightMode) return;
            shoots = shoots.filter((shoot) => shoot.life > 0);
            for (const shoot of shoots) {
                shoot.x += shoot.vx;
                shoot.y += shoot.vy;
                shoot.life -= shoot.decay;
                ctx.strokeStyle = `rgba(255,255,255,${shoot.life})`;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(shoot.x, shoot.y);
                ctx.lineTo(shoot.x - shoot.vx * 2, shoot.y - shoot.vy * 2);
                ctx.stroke();
            }
        }

        function renderStaticFrame() {
            ctx.clearRect(0, 0, width, height);
            drawStars();
        }

        function animate(timestamp) {
            if (!animationRunning) return;
            if (lastFrameTime && timestamp - lastFrameTime < minFrameDelta) {
                requestAnimationFrame(animate);
                return;
            }

            lastFrameTime = timestamp;
            frameCount += 1;

            ctx.clearRect(0, 0, width, height);
            drawStars();
            drawGlobe();
            drawShoots();

            requestAnimationFrame(animate);
        }

        const onResize = () => {
            cancelAnimationFrame(resizeRaf);
            resizeRaf = requestAnimationFrame(resize);
        };

        document.addEventListener('visibilitychange', () => {
            animationRunning = !document.hidden;
            if (animationRunning && !prefersReducedMotion) {
                requestAnimationFrame(animate);
            }
        });

        if (!useLightMode) {
            setInterval(() => {
                if (Math.random() > 0.7) spawnShoot();
            }, 2400);
            if (Math.random() > 0.98) spawnShoot();
        }

        window.addEventListener('resize', onResize, { passive: true });
        if (!isSmallScreen && !useLightMode) {
            window.addEventListener('mousemove', (event) => {
                targetAngleY = (event.clientX - width / 2) * 0.00002;
                targetAngleX = (event.clientY - height / 2) * 0.00002;
            }, { passive: true });
        }

        resize();
        if (prefersReducedMotion) {
            renderStaticFrame();
            return;
        }
        requestAnimationFrame(animate);
    };

    const scheduleStart = () => {
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(start, { timeout: 1200 });
            return;
        }
        setTimeout(start, 300);
    };

    if (document.readyState === 'complete') {
        scheduleStart();
    } else {
        window.addEventListener('load', scheduleStart, { once: true });
    }
})();

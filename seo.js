(function () {
    "use strict";

    if (window.__SHARP_SEO_INIT__) {
        return;
    }
    window.__SHARP_SEO_INIT__ = true;

    var head = document.head || document.getElementsByTagName("head")[0];
    if (!head) {
        return;
    }

    // Optional globals:
    // window.__SEO_CONFIG = { siteUrl, siteName, organizationName, logo, sameAs, defaultImage, twitterSite };
    // window.__SEO_PAGE = { title, description, image, canonicalPath, dateModified, schemaName, openGraph: {}, twitter: {} };
    var globalConfig = window.__SEO_CONFIG || {};
    var pageOverride = window.__SEO_PAGE || {};
    var siteName = globalConfig.siteName || "Sharp AI";
    var defaultDescription = globalConfig.defaultDescription || "Create AI bots quickly and deploy across channels with Sharp AI.";

    var pageMetaByPath = {
        "index.html": {
            title: "Sharp AI - Build AI Bots. Deploy Everywhere.",
            description: "Create AI bots in minutes and deploy to Telegram, WhatsApp, Discord, and websites from one platform."
        },
        "builder.html": {
            title: "Bot Builder - Sharp AI",
            description: "Design, configure, and launch AI bots with the visual Sharp AI bot builder."
        },
        "channels.html": {
            title: "Channels - Sharp AI",
            description: "Connect and deploy your Sharp AI bot to messaging platforms and web channels."
        },
        "dashboard.html": {
            title: "Dashboard - Sharp AI",
            description: "Manage active bots, monitor performance, and control deployments from the Sharp AI dashboard."
        },
        "login.html": {
            title: "Login - Sharp AI",
            description: "Sign in or create your Sharp AI account to build and manage AI bots."
        },
        "marketplace.html": {
            title: "Marketplace - Sharp AI",
            description: "Browse, install, and publish bot templates and integrations in the Sharp AI marketplace."
        },
        "pricing.html": {
            title: "Pricing - Sharp AI",
            description: "Review Sharp AI pricing, usage costs, and plan options for creators and teams."
        },
        "sharp-token.html": {
            title: "$Sharp Token - The Currency of AI",
            description: "Learn how the $Sharp token powers rewards, utility, and participation in the Sharp AI ecosystem."
        },
        "tokenomics.html": {
            title: "Tokenomics - Sharp AI $Sharp",
            description: "Understand $Sharp supply, allocation, utility, and incentives across the Sharp AI token economy."
        }
    };

    function resolveOrigin() {
        var configuredUrl = globalConfig.siteUrl || globalConfig.origin;
        if (typeof configuredUrl === "string" && configuredUrl.trim()) {
            try {
                return new URL(configuredUrl, window.location.origin).origin;
            } catch (error) {
                // Fall through to runtime origin.
            }
        }
        return window.location.origin;
    }

    function resolvePageKey(pathname) {
        if (!pathname || pathname === "/") {
            return "index.html";
        }
        var normalized = pathname.replace(/\/+$/, "");
        if (!normalized) {
            return "index.html";
        }
        var lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
        if (!lastSegment) {
            return "index.html";
        }
        return lastSegment.includes(".") ? lastSegment : (lastSegment + ".html");
    }

    function toAbsoluteUrl(input, fallbackPath) {
        var value = input;
        if (typeof value !== "string" || !value.trim()) {
            value = fallbackPath || "/";
        }
        try {
            return new URL(value, origin).toString();
        } catch (error) {
            return origin + "/";
        }
    }

    function normalizeDate(input) {
        var date = new Date(input);
        if (Number.isNaN(date.getTime())) {
            return "";
        }
        return date.toISOString();
    }

    function resolveDateModified() {
        var fromOverride = pageOverride.dateModified;
        if (fromOverride) {
            var overrideDate = normalizeDate(fromOverride);
            if (overrideDate) {
                return overrideDate;
            }
        }

        var fromDocument = document.lastModified;
        if (fromDocument) {
            var docDate = normalizeDate(fromDocument);
            if (docDate) {
                return docDate;
            }
        }

        return new Date().toISOString();
    }

    function removeDuplicateNodes(selector, keepNode) {
        var nodes = Array.from(head.querySelectorAll(selector));
        nodes.forEach(function (node) {
            if (node !== keepNode) {
                node.remove();
            }
        });
    }

    function upsertMeta(attribute, key, content) {
        var selector = "meta[" + attribute + "=\"" + key + "\"]";
        var existing = head.querySelector(selector);
        var meta = existing || document.createElement("meta");
        meta.setAttribute(attribute, key);
        meta.setAttribute("content", content);
        if (!existing) {
            head.appendChild(meta);
        }
        removeDuplicateNodes(selector, meta);
    }

    function removeMeta(attribute, key) {
        var selector = "meta[" + attribute + "=\"" + key + "\"]";
        Array.from(head.querySelectorAll(selector)).forEach(function (node) {
            node.remove();
        });
    }

    function upsertCanonical(url) {
        var selector = "link[rel=\"canonical\"]";
        var existing = head.querySelector(selector);
        var canonical = existing || document.createElement("link");
        canonical.setAttribute("rel", "canonical");
        canonical.setAttribute("href", url);
        if (!existing) {
            head.appendChild(canonical);
        }
        removeDuplicateNodes(selector, canonical);
    }

    function collectSchemaTypes(value, output) {
        if (!value) {
            return;
        }

        if (Array.isArray(value)) {
            value.forEach(function (item) {
                collectSchemaTypes(item, output);
            });
            return;
        }

        if (typeof value !== "object") {
            return;
        }

        var schemaType = value["@type"];
        if (typeof schemaType === "string") {
            output.push(schemaType);
        } else if (Array.isArray(schemaType)) {
            schemaType.forEach(function (item) {
                if (typeof item === "string") {
                    output.push(item);
                }
            });
        }

        if (Array.isArray(value["@graph"])) {
            collectSchemaTypes(value["@graph"], output);
        }
    }

    function scriptContainsManagedType(script, managedTypes) {
        try {
            var parsed = JSON.parse(script.textContent || "{}");
            var foundTypes = [];
            collectSchemaTypes(parsed, foundTypes);
            return foundTypes.some(function (type) {
                return managedTypes.indexOf(type) !== -1;
            });
        } catch (error) {
            return false;
        }
    }

    function cleanupSchemaScripts(managedTypes) {
        var scripts = Array.from(head.querySelectorAll("script[type=\"application/ld+json\"]"));
        scripts.forEach(function (script) {
            if (script.dataset.seoManaged === "true") {
                script.remove();
                return;
            }
            if (scriptContainsManagedType(script, managedTypes)) {
                script.remove();
            }
        });
    }

    function writeJsonLd(id, payload) {
        var script = document.createElement("script");
        script.type = "application/ld+json";
        script.id = id;
        script.dataset.seoManaged = "true";
        script.textContent = JSON.stringify(payload);
        head.appendChild(script);
        removeDuplicateNodes("#" + id, script);
    }

    var origin = resolveOrigin();
    var pageKey = resolvePageKey(window.location.pathname || "/");
    var defaultPageMeta = pageMetaByPath[pageKey] || pageMetaByPath["index.html"];
    var openGraphOverride = pageOverride.openGraph || {};
    var twitterOverride = pageOverride.twitter || {};

    var title = pageOverride.title || defaultPageMeta.title || document.title || siteName;
    var description = pageOverride.description || defaultPageMeta.description || defaultDescription;
    var canonicalPath = pageOverride.canonicalPath || window.location.pathname || "/";
    var canonicalUrl = toAbsoluteUrl(canonicalPath, "/");
    var sharedImage = pageOverride.image || globalConfig.defaultImage || "";
    var ogImage = openGraphOverride.image || sharedImage || "";
    var twitterImage = twitterOverride.image || sharedImage || "";

    var ogTitle = openGraphOverride.title || title;
    var ogDescription = openGraphOverride.description || description;
    var ogType = openGraphOverride.type || "website";
    var ogUrl = openGraphOverride.url ? toAbsoluteUrl(openGraphOverride.url, canonicalPath) : canonicalUrl;

    var twitterTitle = twitterOverride.title || title;
    var twitterDescription = twitterOverride.description || description;
    var twitterUrl = twitterOverride.url ? toAbsoluteUrl(twitterOverride.url, canonicalPath) : canonicalUrl;
    var twitterCard = twitterOverride.card || (twitterImage ? "summary_large_image" : "summary");

    document.title = title;
    var existingTitle = head.querySelector("title");
    if (!existingTitle) {
        existingTitle = document.createElement("title");
        head.appendChild(existingTitle);
    }
    existingTitle.textContent = title;
    removeDuplicateNodes("title", existingTitle);

    upsertCanonical(canonicalUrl);
    upsertMeta("name", "description", description);

    upsertMeta("property", "og:title", ogTitle);
    upsertMeta("property", "og:description", ogDescription);
    upsertMeta("property", "og:type", ogType);
    upsertMeta("property", "og:url", ogUrl);
    upsertMeta("property", "og:site_name", siteName);
    if (ogImage) {
        upsertMeta("property", "og:image", toAbsoluteUrl(ogImage, "/"));
    } else {
        removeMeta("property", "og:image");
    }

    upsertMeta("name", "twitter:card", twitterCard);
    upsertMeta("name", "twitter:title", twitterTitle);
    upsertMeta("name", "twitter:description", twitterDescription);
    upsertMeta("name", "twitter:url", twitterUrl);
    if (twitterImage) {
        upsertMeta("name", "twitter:image", toAbsoluteUrl(twitterImage, "/"));
    } else {
        removeMeta("name", "twitter:image");
    }

    if (typeof globalConfig.twitterSite === "string" && globalConfig.twitterSite.trim()) {
        upsertMeta("name", "twitter:site", globalConfig.twitterSite.trim());
    }

    var managedSchemaTypes = ["Organization", "WebSite", "WebPage"];
    cleanupSchemaScripts(managedSchemaTypes);

    var organizationSchema = {
        "@context": "https://schema.org",
        "@type": "Organization",
        "@id": origin + "/#organization",
        name: globalConfig.organizationName || siteName,
        url: origin + "/"
    };
    if (typeof globalConfig.logo === "string" && globalConfig.logo.trim()) {
        organizationSchema.logo = toAbsoluteUrl(globalConfig.logo, "/");
    }
    if (Array.isArray(globalConfig.sameAs) && globalConfig.sameAs.length > 0) {
        organizationSchema.sameAs = globalConfig.sameAs.slice();
    }

    var websiteSchema = {
        "@context": "https://schema.org",
        "@type": "WebSite",
        "@id": origin + "/#website",
        url: origin + "/",
        name: siteName,
        publisher: {
            "@id": origin + "/#organization"
        }
    };

    var pageSchema = {
        "@context": "https://schema.org",
        "@type": "WebPage",
        "@id": canonicalUrl + "#webpage",
        url: canonicalUrl,
        name: pageOverride.schemaName || title,
        description: description,
        dateModified: resolveDateModified(),
        isPartOf: {
            "@id": origin + "/#website"
        },
        about: {
            "@id": origin + "/#organization"
        }
    };

    writeJsonLd("seo-schema-organization", organizationSchema);
    writeJsonLd("seo-schema-website", websiteSchema);
    writeJsonLd("seo-schema-webpage", pageSchema);
})();

DOMAIN ?= mcp.example.com

.PHONY: deploy restart stop logs ps health token nginx-setup ssl

deploy:
	docker compose up -d --build

restart:
	docker compose restart mcp-postgresdb

stop:
	docker compose stop mcp-postgresdb

logs:
	docker compose logs -f mcp-postgresdb

ps:
	docker compose ps

health:
	curl --fail --silent --show-error http://127.0.0.1:3000/health

token:
	@openssl rand -hex 32

# Install the nginx configuration after obtaining a certificate.
nginx-setup:
	cp .docker/nginx.conf /etc/nginx/sites-available/mcp-postgresdb
	sed -i 's/mcp.example.com/$(DOMAIN)/g' /etc/nginx/sites-available/mcp-postgresdb
	ln -sf /etc/nginx/sites-available/mcp-postgresdb /etc/nginx/sites-enabled/mcp-postgresdb
	nginx -t && systemctl reload nginx

ssl:
	certbot certonly --nginx -d "$(DOMAIN)"

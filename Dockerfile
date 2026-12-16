FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/fixtures ./fixtures
COPY --from=build /app/src/assets/graphics/backgrounds ./dist/src/assets/graphics/backgrounds
COPY --from=build /app/src/assets/graphics/branding ./dist/src/assets/graphics/branding
COPY --from=build /app/src/assets/graphics/divisions ./dist/src/assets/graphics/divisions
COPY --from=build /app/src/assets/graphics/fonts ./dist/src/assets/graphics/fonts
USER node
CMD ["node", "dist/src/index.js"]

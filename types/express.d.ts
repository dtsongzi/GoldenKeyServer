// Express 请求上由本项目中间件挂载的字段。全局声明后，各路由模块直接用 req.user 不再报错。
import 'express';

declare global {
  namespace Express {
    interface Request {
      user?: any;
      _respBody?: any;
      _errorLogged?: boolean;
    }
  }
}

export {};
